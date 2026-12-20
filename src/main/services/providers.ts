import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import type { CloudApiClient } from './cloudApi';
import { cleanWhiteBgPixels } from './ffmpeg';

export type ModelCategory = 'image' | 'video';
export type ProviderGroup = 'studio_official' | 'workflow_engine' | 'vendor_official' | 'custom';
export type PromptDialect = 'minimax_h3' | 'seedance_20' | 'seedance_25' | 'wan_30' | 'img';

export interface NodeMapping {
  slot: string; // 'prompt' | 'ref_image_1' | 'ref_image_2' | 'duration' | 'aspect_ratio' | 'seed' | 'output'
  label: string;
  nodeId: string;
  field: string;
}

export interface ProviderModel {
  id: string;
  name: string;
  kind: ModelCategory;
  dialect: PromptDialect;
  meta: string;
}

export interface ProviderConfig {
  id: string;
  category: ModelCategory;
  group: ProviderGroup;
  engineType?: 'comfyui' | 'runninghub';
  name: string;
  badge: string;
  isOfficial: boolean;
  protocol: string;
  baseUrl: string;
  apiKey: string;
  statusText: string;
  // Workflow engine specific fields
  workflowPath?: string;
  workflowName?: string;
  appId?: string;
  nodeMappings?: NodeMapping[];
  models: ProviderModel[];
}

export interface ProvidersState {
  activeImageKey: string;
  activeVideoKey: string;
  providers: ProviderConfig[];
}

export const OFFICIAL_IMAGE_KEY = 'haoge-official-image::official-img-2k';
export const OFFICIAL_VIDEO_KEY = 'haoge-official-video::official-h3-768p';

export function buildDefaultProviders(): ProviderConfig[] {
  return [
    // ==================== 🎨 生图模型 ====================
    {
      id: 'haoge-official-image',
      category: 'image',
      group: 'studio_official',
      name: '官方图片服务',
      badge: '官方积分',
      isOfficial: true,
      protocol: 'studio_official_image',
      baseUrl: '官方内置（免填）',
      apiKey: '',
      statusText: '开箱即用，支持垫图参考（2 积分/张，失败自动退）',
      models: [
        { id: 'official-img-2k', name: '官方高清生图 (2K)', kind: 'image', dialect: 'img', meta: '2 积分/张 · 适合日常出图' },
        { id: 'official-img-4k', name: '官方超清生图 (4K)', kind: 'image', dialect: 'img', meta: '2 积分/张 · 更高细节' },
      ],
    },
    {
      id: 'workflow-img-comfyui',
      category: 'image',
      group: 'workflow_engine',
      engineType: 'comfyui',
      name: '本地 ComfyUI（生图）',
      badge: '本地免费',
      isOfficial: false,
      protocol: 'comfyui_workflow',
      baseUrl: 'http://127.0.0.1:8188',
      apiKey: '',
      statusText: '连你自己的本地或局域网 ComfyUI，选好工作流文件就能出图',
      workflowPath: '',
      workflowName: '',
      nodeMappings: [
        { slot: 'prompt', label: '提示词节点', nodeId: '6', field: 'text' },
        { slot: 'ref_image_1', label: '参考图节点', nodeId: '12', field: 'image' },
        { slot: 'seed', label: '随机种子', nodeId: '25', field: 'seed' },
        { slot: 'output', label: '输出节点', nodeId: '31', field: 'SaveImage' },
      ],
      models: [
        { id: 'comfy-img-default', name: '本地 ComfyUI 生图工作流', kind: 'image', dialect: 'img', meta: '用自己显卡跑，不扣积分' },
      ],
    },
    {
      id: 'workflow-img-runninghub',
      category: 'image',
      group: 'workflow_engine',
      engineType: 'runninghub',
      name: 'RunningHub（生图）',
      badge: '云端工作流',
      isOfficial: false,
      protocol: 'runninghub_workflow',
      baseUrl: 'https://www.runninghub.ai',
      apiKey: '',
      appId: '',
      statusText: '填自己的 Key 和 App ID / 工作流 ID，拉取节点后即可出图',
      nodeMappings: [
        { slot: 'prompt', label: '提示词节点', nodeId: '', field: 'prompt' },
        { slot: 'ref_image_1', label: '参考图节点', nodeId: '', field: 'image' },
        { slot: 'aspect_ratio', label: '画幅比例', nodeId: '', field: 'aspect_ratio' },
      ],
      models: [
        { id: 'rh-img-app', name: 'RunningHub 生图工作流', kind: 'image', dialect: 'img', meta: '扣自己的 RunningHub 余额' },
      ],
    },
    {
      id: 'vendor-img-openai',
      category: 'image',
      group: 'vendor_official',
      name: 'OpenAI 官方',
      badge: '官方接口',
      isOfficial: false,
      protocol: 'openai_image',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      statusText: '填自己的 OpenAI Key 就能用（也支持改兼容地址）',
      models: [{ id: 'gpt-image-1', name: 'GPT Image 1', kind: 'image', dialect: 'img', meta: '自有 Key 直连' }],
    },
    {
      id: 'vendor-img-google',
      category: 'image',
      group: 'vendor_official',
      name: 'Google 官方',
      badge: '官方接口',
      isOfficial: false,
      protocol: 'google_image',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: '',
      statusText: '填自己的 Google API Key 就能用',
      models: [{ id: 'gemini-2.5-flash-image', name: 'Gemini 生图', kind: 'image', dialect: 'img', meta: '自有 Key 直连' }],
    },
    {
      id: 'vendor-img-dashscope',
      category: 'image',
      group: 'vendor_official',
      name: '阿里云百炼官方',
      badge: '官方接口',
      isOfficial: false,
      protocol: 'dashscope_image',
      baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
      apiKey: '',
      statusText: '填自己的百炼 Key，支持千问生图/改图',
      models: [{ id: 'qwen-image-edit', name: 'Qwen 生图/改图', kind: 'image', dialect: 'img', meta: '自有 Key 直连' }],
    },
    {
      id: 'vendor-img-volc',
      category: 'image',
      group: 'vendor_official',
      name: '火山方舟 / 即梦官方',
      badge: '官方接口',
      isOfficial: false,
      protocol: 'volc_image',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: '',
      statusText: '填自己的火山方舟 Key 就能用',
      models: [{ id: 'seedream-3.0', name: 'Seedream 3.0', kind: 'image', dialect: 'img', meta: '自有 Key 直连' }],
    },

    // ==================== 🎬 生视频模型 ====================
    {
      id: 'haoge-official-video',
      category: 'video',
      group: 'studio_official',
      name: '官方视频服务',
      badge: '官方积分',
      isOfficial: true,
      protocol: 'studio_official_video',
      baseUrl: '官方内置（免填）',
      apiKey: '',
      statusText: '开箱即用，支持多图参考和原声带货（15 积分/段，失败自动退）',
      models: [
        { id: 'official-h3-768p', name: '官方 MiniMax H3 (768p)', kind: 'video', dialect: 'minimax_h3', meta: '4–15秒 · 15 积分/段' },
      ],
    },
    {
      id: 'workflow-vid-comfyui',
      category: 'video',
      group: 'workflow_engine',
      engineType: 'comfyui',
      name: '本地 ComfyUI（生视频）',
      badge: '本地工作流',
      isOfficial: false,
      protocol: 'comfyui_workflow',
      baseUrl: 'http://127.0.0.1:8188',
      apiKey: '',
      statusText: '支持本地 ComfyUI 里的 MiniMax 节点、Wan 等任意视频工作流',
      workflowPath: '',
      workflowName: '',
      nodeMappings: [
        { slot: 'prompt', label: '提示词节点', nodeId: '18', field: 'prompt' },
        { slot: 'ref_image_1', label: '参考图 1', nodeId: '10', field: 'image' },
        { slot: 'ref_image_2', label: '参考图 2', nodeId: '11', field: 'image' },
        { slot: 'duration', label: '视频时长', nodeId: '18', field: 'duration' },
        { slot: 'output', label: '输出节点', nodeId: '42', field: 'SaveVideo' },
      ],
      models: [
        { id: 'comfy-minimax', name: 'ComfyUI · MiniMax 节点工作流', kind: 'video', dialect: 'minimax_h3', meta: '自动配 H3 提示词' },
        { id: 'comfy-wan', name: 'ComfyUI · 本地 Wan 视频工作流', kind: 'video', dialect: 'wan_30', meta: '用自己显卡跑，不扣积分' },
      ],
    },
    {
      id: 'workflow-vid-runninghub',
      category: 'video',
      group: 'workflow_engine',
      engineType: 'runninghub',
      name: 'RunningHub（生视频）',
      badge: '云端工作流',
      isOfficial: false,
      protocol: 'runninghub_workflow',
      baseUrl: 'https://www.runninghub.ai',
      apiKey: '',
      appId: '',
      statusText: '填自己的 Key 和 App ID，拉取节点绑定后直接出视频',
      nodeMappings: [
        { slot: 'prompt', label: '提示词节点', nodeId: '', field: 'prompt' },
        { slot: 'ref_image_1', label: '参考图 1', nodeId: '', field: 'image' },
        { slot: 'ref_image_2', label: '参考图 2', nodeId: '', field: 'image' },
        { slot: 'duration', label: '视频时长', nodeId: '', field: 'duration' },
        { slot: 'aspect_ratio', label: '画幅比例', nodeId: '', field: 'aspect_ratio' },
      ],
      models: [
        { id: 'rh-h3-app', name: 'RunningHub · MiniMax H3 工作流', kind: 'video', dialect: 'minimax_h3', meta: '扣自己的 RunningHub 余额' },
        { id: 'rh-custom-app', name: 'RunningHub · 自定义视频工作流', kind: 'video', dialect: 'seedance_25', meta: '绑定任意 App ID' },
      ],
    },
    {
      id: 'vendor-vid-minimax',
      category: 'video',
      group: 'vendor_official',
      name: 'MiniMax 官方',
      badge: '官方接口',
      isOfficial: false,
      protocol: 'minimax_async',
      baseUrl: 'https://api.minimaxi.com/v1',
      apiKey: '',
      statusText: '填自己的 MiniMax 官方 Key 就能用',
      models: [{ id: 'MiniMax-Hailuo-H3', name: 'MiniMax H3 官方', kind: 'video', dialect: 'minimax_h3', meta: '自有 Key 直连' }],
    },
    {
      id: 'vendor-vid-volc',
      category: 'video',
      group: 'vendor_official',
      name: '火山方舟 / 即梦官方',
      badge: '官方接口',
      isOfficial: false,
      protocol: 'seedance_v2',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: '',
      statusText: '填自己的火山方舟 Key，支持 Seedance 2.0 / 2.5',
      models: [
        { id: 'seedance-2.0', name: 'Seedance 2.0', kind: 'video', dialect: 'seedance_20', meta: '自动切 2.0 提示词' },
        { id: 'seedance-2.5', name: 'Seedance 2.5', kind: 'video', dialect: 'seedance_25', meta: '自动切 2.5 提示词' },
      ],
    },
    {
      id: 'vendor-vid-dashscope',
      category: 'video',
      group: 'vendor_official',
      name: '阿里云百炼官方',
      badge: '官方接口',
      isOfficial: false,
      protocol: 'dashscope_async',
      baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
      apiKey: '',
      statusText: '填自己的百炼 Key，支持 Wan 3.0 视频',
      models: [{ id: 'wan-3.0-i2v', name: 'Wan 3.0 视频', kind: 'video', dialect: 'wan_30', meta: '自有 Key 直连' }],
    },
    {
      id: 'vendor-vid-kling',
      category: 'video',
      group: 'vendor_official',
      name: '可灵官方',
      badge: '官方接口',
      isOfficial: false,
      protocol: 'kling_async',
      baseUrl: 'https://api.klingai.com/v1',
      apiKey: '',
      statusText: '填自己的可灵官方 Key 就能用',
      models: [{ id: 'kling-v2-master', name: '可灵 2.x 视频', kind: 'video', dialect: 'seedance_25', meta: '自有 Key 直连' }],
    },
    {
      id: 'vendor-vid-google',
      category: 'video',
      group: 'vendor_official',
      name: 'Google Veo 官方',
      badge: '官方接口',
      isOfficial: false,
      protocol: 'google_veo',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: '',
      statusText: '填自己的 Google API Key 就能用',
      models: [{ id: 'veo-3-generate', name: 'Veo 3 视频', kind: 'video', dialect: 'seedance_25', meta: '自有 Key 直连' }],
    },
  ];
}

function encodeSecret(v: string): string {
  if (!v) return '';
  if (safeStorage?.isEncryptionAvailable?.()) {
    return 'enc:' + safeStorage.encryptString(v).toString('base64');
  }
  return v;
}

function decodeSecret(v: unknown): string {
  if (!v || typeof v !== 'string') return '';
  if (v.startsWith('enc:') && safeStorage?.isEncryptionAvailable?.()) {
    try {
      return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'));
    } catch {
      return '';
    }
  }
  return v;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function detectImageMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

function fileToRawBase64(filePath: string): { mime: string; base64: string } {
  return {
    mime: detectImageMime(filePath),
    base64: fs.readFileSync(filePath).toString('base64'),
  };
}

function fileToDataUrl(filePath: string): string {
  const { mime, base64 } = fileToRawBase64(filePath);
  return `data:${mime};base64,${base64}`;
}

export class ProviderRegistry {
  private filePath: string;
  private pollIntervalMs: number;

  constructor(userDataDir: string, options?: { pollIntervalMs?: number }) {
    this.filePath = path.join(userDataDir, 'providers_encrypted.json');
    this.pollIntervalMs = options?.pollIntervalMs ?? 5000;
  }

  load(): ProvidersState {
    const defaults = buildDefaultProviders();
    if (!fs.existsSync(this.filePath)) {
      return {
        activeImageKey: OFFICIAL_IMAGE_KEY,
        activeVideoKey: OFFICIAL_VIDEO_KEY,
        providers: defaults,
      };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as {
        activeImageKey?: string;
        activeVideoKey?: string;
        providers?: ProviderConfig[];
      };
      const savedList = Array.isArray(raw.providers) ? raw.providers : [];
      const savedById = new Map(savedList.map((p) => [p.id, p]));
      const merged: ProviderConfig[] = [];

      // Keep all built-in defaults updated while preserving user's saved keys, URLs, workflow mappings & models
      for (const def of defaults) {
        const s = savedById.get(def.id);
        if (!s) {
          merged.push(def);
        } else {
          merged.push({
            ...def,
            baseUrl: def.isOfficial ? def.baseUrl : String(s.baseUrl || def.baseUrl),
            apiKey: def.isOfficial ? '' : decodeSecret(s.apiKey),
            workflowPath: s.workflowPath ?? def.workflowPath,
            workflowName: s.workflowName ?? def.workflowName,
            appId: s.appId ?? def.appId,
            nodeMappings: Array.isArray(s.nodeMappings) && s.nodeMappings.length ? s.nodeMappings : def.nodeMappings,
            models: def.isOfficial
              ? def.models
              : Array.isArray(s.models) && s.models.length
                ? s.models
                : def.models,
          });
        }
      }
      // Append user's custom providers
      for (const s of savedList) {
        if (s.group === 'custom') {
          merged.push({
            ...s,
            apiKey: decodeSecret(s.apiKey),
            models: Array.isArray(s.models) ? s.models : [],
          });
        }
      }

      const activeImageKey = raw.activeImageKey || OFFICIAL_IMAGE_KEY;
      const savedVideoKey = raw.activeVideoKey || OFFICIAL_VIDEO_KEY;
      const activeVideoKey =
        savedVideoKey === 'haoge-official-video::official-h3-1080p' ? OFFICIAL_VIDEO_KEY : savedVideoKey;
      return { activeImageKey, activeVideoKey, providers: merged };
    } catch {
      return {
        activeImageKey: OFFICIAL_IMAGE_KEY,
        activeVideoKey: OFFICIAL_VIDEO_KEY,
        providers: defaults,
      };
    }
  }

  save(state: ProvidersState): ProvidersState {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const serialized = {
      activeImageKey: state.activeImageKey,
      activeVideoKey: state.activeVideoKey,
      providers: state.providers.map((p) => ({
        ...p,
        apiKey: p.isOfficial ? '' : encodeSecret(p.apiKey || ''),
      })),
    };
    fs.writeFileSync(this.filePath, JSON.stringify(serialized, null, 2), 'utf8');
    return this.load();
  }

  resolveModel(key: string): { provider: ProviderConfig; model: ProviderModel } | null {
    const st = this.load();
    const [pid, mid] = String(key || '').split('::');
    const provider = st.providers.find((p) => p.id === pid);
    const model = provider?.models.find((m) => m.id === mid);
    return provider && model ? { provider, model } : null;
  }

  async testConnection(
    providerId: string,
    cloud: CloudApiClient,
  ): Promise<{ ok: boolean; status: number; detail: string }> {
    const st = this.load();
    const p = st.providers.find((x) => x.id === providerId);
    if (!p) return { ok: false, status: 0, detail: '找不到该配置' };

    if (p.isOfficial) {
      try {
        await cloud.healthz();
        return { ok: true, status: 200, detail: '浩哥官方云端在线' };
      } catch (e) {
        return { ok: false, status: 0, detail: `连接失败：${String(e)}` };
      }
    }

    const base = (p.baseUrl || '').replace(/\/+$/, '');
    if (!base) return { ok: false, status: 0, detail: '请先填写接口地址' };

    try {
      if (p.engineType === 'comfyui') {
        const resp = await fetch(`${base}/system_stats`, { method: 'GET' });
        if (!resp.ok) return { ok: false, status: resp.status, detail: `ComfyUI 返回 HTTP ${resp.status}` };
        const data = (await resp.json()) as { devices?: Array<{ name?: string; vram_total?: number }> };
        const dev = data.devices?.[0];
        const gpu = dev?.name ? `${dev.name} (${Math.round((dev.vram_total || 0) / 1073741824)}GB)` : '已就绪';
        return { ok: true, status: 200, detail: `ComfyUI 连接成功 · ${gpu}` };
      }

      if (p.engineType === 'runninghub') {
        if (!p.apiKey) return { ok: false, status: 0, detail: '请先填写 RunningHub API Key' };
        const resp = await fetch(`${base}/uc/openapi/accountStatus`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apikey: p.apiKey }),
        });
        const data = (await resp.json().catch(() => ({}))) as { code?: number; msg?: string; data?: { remainCoins?: string } };
        if (resp.ok && (data.code === 0 || data.data)) {
          return { ok: true, status: 200, detail: `RunningHub 连接成功 · 余额 ${data.data?.remainCoins ?? '正常'}` };
        }
        return { ok: false, status: resp.status, detail: data.msg || `HTTP ${resp.status}` };
      }

      if (!p.apiKey) return { ok: false, status: 0, detail: '请先填写 API Key' };

      if (p.protocol === 'minimax_async') {
        const resp = await fetch(`${base}/query/video_generation?task_id=0`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${p.apiKey}` },
        });
        if (resp.status === 401 || resp.status === 403) {
          return { ok: false, status: resp.status, detail: `API Key 鉴权失败 (HTTP ${resp.status})` };
        }
        if (!resp.ok) {
          return { ok: false, status: resp.status, detail: `接口连接失败 (HTTP ${resp.status})，请检查 Base URL` };
        }
        const body = (await resp.json().catch(() => ({}))) as { base_resp?: { status_code?: number; status_msg?: string } };
        const code = body.base_resp?.status_code;
        if (code === 1004 || code === 2049) {
          return { ok: false, status: 401, detail: `MiniMax 鉴权失败：${body.base_resp?.status_msg || code}` };
        }
        return { ok: true, status: 200, detail: 'MiniMax 官方接口连接成功' };
      }

      if (p.protocol === 'kling_async') {
        const resp = await fetch(`${base}/videos/image2video?pageNum=1&pageSize=1`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${p.apiKey}` },
        });
        if (!resp.ok) {
          return { ok: false, status: resp.status, detail: `可灵接口连接失败 (HTTP ${resp.status})` };
        }
        return { ok: true, status: resp.status, detail: '可灵官方接口连接成功' };
      }

      const headers: Record<string, string> =
        p.protocol === 'google_image' || p.protocol === 'google_veo'
          ? { 'x-goog-api-key': p.apiKey }
          : { Authorization: `Bearer ${p.apiKey}` };
      const resp = await fetch(`${base}/models`, { method: 'GET', headers });
      if (!resp.ok) {
        const hint =
          resp.status === 401 || resp.status === 403
            ? `API Key 无效或无权限 (HTTP ${resp.status})`
            : `接口路径或地址不可用 (HTTP ${resp.status})`;
        return { ok: false, status: resp.status, detail: hint };
      }
      return {
        ok: true,
        status: resp.status,
        detail: '接口连接成功（本地直连）',
      };
    } catch (e) {
      return { ok: false, status: 0, detail: `连接失败：${String(e)}` };
    }
  }

  async fetchRunningHubNodes(providerId: string): Promise<{ ok: boolean; nodes: NodeMapping[]; detail: string }> {
    const st = this.load();
    const p = st.providers.find((x) => x.id === providerId);
    if (!p || p.engineType !== 'runninghub') return { ok: false, nodes: [], detail: '不是 RunningHub 配置' };
    if (!p.apiKey || !p.appId) return { ok: false, nodes: [], detail: '请先填好 API Key 和 App ID' };
    const base = p.baseUrl.replace(/\/+$/, '');
    const resp = await fetch(`${base}/api/openapi/getNodeInfoList`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: p.apiKey, webappId: p.appId }),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      data?: { nodeInfoList?: Array<{ nodeId: string; fieldName: string; description?: string }> };
    };
    const list = data.data?.nodeInfoList || [];
    if (!list.length) {
      return { ok: false, nodes: [], detail: data.msg || '未拉取到节点，请检查 App ID 与 Key' };
    }
    const mapped: NodeMapping[] = list.slice(0, 14).map((item, idx) => {
      const fn = String(item.fieldName || '').toLowerCase();
      let slot = `field_${idx + 1}`;
      if (fn.includes('prompt') || fn.includes('text')) slot = 'prompt';
      else if (fn.includes('image')) slot = `ref_image_${idx + 1}`;
      else if (fn.includes('duration')) slot = 'duration';
      else if (fn.includes('ratio') || fn.includes('aspect')) slot = 'aspect_ratio';
      return {
        slot,
        label: item.description || item.fieldName || `节点 ${item.nodeId}`,
        nodeId: String(item.nodeId),
        field: String(item.fieldName),
      };
    });
    p.nodeMappings = mapped;
    this.save(st);
    return { ok: true, nodes: mapped, detail: `已自动拉取 ${mapped.length} 个可填节点` };
  }

  // ==================== REAL MEDIA EXECUTION ENGINES ====================
  async generateImage(args: {
    modelKey?: string;
    cloud: CloudApiClient;
    uploadImageCached: (localPath: string) => Promise<string>;
    prompt: string;
    aspectRatio: string;
    refImagePaths: string[];
    existingRefOssKeys?: string[];
    workDir: string;
    filename: string;
    requestId?: string;
    isWhiteBg?: boolean;
  }): Promise<{ localPath: string; sizeBytes: number; ossKey?: string }> {
    const st = this.load();
    const resolved = this.resolveModel(args.modelKey || st.activeImageKey);
    if (!resolved || resolved.provider.category !== 'image') throw new Error('项目模型不可用，请重新选择模型');
    const { provider, model } = resolved;
    const destPath = path.join(args.workDir, '02_refs', path.basename(args.filename));
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    const finalizeByokWhiteBg = async (res: { localPath: string; sizeBytes: number; ossKey?: string }) => {
      if (args.isWhiteBg && provider.protocol !== 'studio_official_image') {
        try {
          await cleanWhiteBgPixels(res.localPath);
          if (fs.existsSync(res.localPath)) {
            res.sizeBytes = fs.statSync(res.localPath).size;
          }
        } catch {
          // 清洗失败不阻断出图，保留原生成图
        }
      }
      return res;
    };

    // 1. Official Studio Image Pool
    if (provider.protocol === 'studio_official_image') {
      const refKeys: string[] = [...(args.existingRefOssKeys || [])];
      for (const p of args.refImagePaths.slice(0, 10)) {
        if (!p || !fs.existsSync(p)) {
          throw new Error(`参考图文件不存在：${path.basename(p || '')}`);
        }
        refKeys.push(await args.uploadImageCached(p));
      }
      const resolution = model.id.includes('4k') ? '4k' : '2k';
      const reqId = args.requestId || `img_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      const created = (await args.cloud.submitOfficialImage({
        request_id: reqId,
        prompt: args.prompt,
        aspect_ratio: args.aspectRatio || '9:16',
        resolution,
        ref_image_oss_keys: refKeys.slice(0, 10),
      })) as { job_id: string };
      return this.pollOfficialMediaJob(args.cloud, created.job_id, destPath);
    }

    // 2. Local ComfyUI Workflow Engine
    if (provider.protocol === 'comfyui_workflow') {
      return finalizeByokWhiteBg(
        await this.runComfyUiWorkflow(provider, {
          prompt: args.prompt,
          refImagePaths: args.refImagePaths,
          destPath,
          expectKind: 'image',
        }),
      );
    }

    // 3. RunningHub Workflow / App Engine
    if (provider.protocol === 'runninghub_workflow') {
      return finalizeByokWhiteBg(
        await this.runRunningHubWorkflow(provider, {
          prompt: args.prompt,
          aspectRatio: args.aspectRatio,
          refImagePaths: args.refImagePaths,
          destPath,
        }),
      );
    }

    // 4. Google Gemini Native Image
    if (provider.protocol === 'google_image') {
      if (!provider.apiKey) throw new Error(`请先在「模型设置」里填入 ${provider.name} 的 API Key`);
      const parts: Array<Record<string, unknown>> = [];
      for (const p of args.refImagePaths.slice(0, 4)) {
        if (fs.existsSync(p)) {
          const ext = path.extname(p).toLowerCase();
          const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
          parts.push({ inlineData: { mimeType: mime, data: fs.readFileSync(p).toString('base64') } });
        }
      }
      parts.push({ text: args.prompt });
      const base = provider.baseUrl.replace(/\/+$/, '');
      const resp = await fetch(`${base}/models/${model.id}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': provider.apiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: { responseModalities: ['IMAGE'] },
        }),
      });
      if (!resp.ok) throw new Error(`${provider.name} 生图失败 (HTTP ${resp.status}): ${(await resp.text()).slice(0, 220)}`);
      const payload = (await resp.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> } }>;
      };
      const imgPart = payload.candidates?.[0]?.content?.parts?.find((x) => x.inlineData?.data);
      if (!imgPart?.inlineData?.data) throw new Error(`${provider.name} 未返回图片数据`);
      const buf = Buffer.from(imgPart.inlineData.data, 'base64');
      fs.writeFileSync(destPath, buf);
      return finalizeByokWhiteBg({ localPath: destPath, sizeBytes: buf.length });
    }

    // 5. Aliyun DashScope Official Image (Qwen-Image multimodal edit / Wanx text2image)
    if (provider.protocol === 'dashscope_image') {
      if (!provider.apiKey) throw new Error(`请先在「模型设置」里填入 ${provider.name} 的 API Key`);
      const base = provider.baseUrl.replace(/\/+$/, '');
      const validRefs = args.refImagePaths.filter((p) => p && fs.existsSync(p));
      const dsSize =
        args.aspectRatio === '16:9'
          ? '1280*720'
          : args.aspectRatio === '4:3'
            ? '1152*864'
            : args.aspectRatio === '1:1'
              ? '1024*1024'
              : args.aspectRatio === '3:4'
                ? '864*1152'
                : '720*1280';

      if (validRefs.length > 0 || model.id.toLowerCase().includes('qwen-image')) {
        const content: Array<Record<string, unknown>> = [
          ...validRefs.slice(0, 4).map((p) => ({ image: fileToDataUrl(p) })),
          { text: args.prompt },
        ];
        const resp = await fetch(`${base}/services/aigc/multimodal-generation/generation`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: model.id,
            input: { messages: [{ role: 'user', content }] },
            parameters: { size: dsSize, n: 1 },
          }),
        });
        if (!resp.ok) {
          throw new Error(`${provider.name} 生图失败 (HTTP ${resp.status}): ${(await resp.text()).slice(0, 220)}`);
        }
        const json = (await resp.json()) as {
          output?: { choices?: Array<{ message?: { content?: Array<{ image?: string }> } }> };
        };
        const imgUrl = json.output?.choices?.[0]?.message?.content?.find((x) => x.image)?.image;
        if (!imgUrl) throw new Error(`${provider.name} 未返回图片链接`);
        if (imgUrl.startsWith('data:image/')) {
          const b64 = imgUrl.split(',')[1] || '';
          const buf = Buffer.from(b64, 'base64');
          fs.writeFileSync(destPath, buf);
          return finalizeByokWhiteBg({ localPath: destPath, sizeBytes: buf.length });
        }
        return finalizeByokWhiteBg(await args.cloud.downloadUrlToFile(imgUrl, destPath));
      }

      const submitResp = await fetch(`${base}/services/aigc/text2image/image-synthesis`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json',
          'X-DashScope-Async': 'enable',
        },
        body: JSON.stringify({
          model: model.id,
          input: { prompt: args.prompt },
          parameters: { size: dsSize, n: 1 },
        }),
      });
      if (!submitResp.ok) {
        throw new Error(`${provider.name} 提交生图失败 (HTTP ${submitResp.status}): ${(await submitResp.text()).slice(0, 220)}`);
      }
      const submitJson = (await submitResp.json()) as { output?: { task_id?: string; results?: Array<{ url?: string }> } };
      const directUrl = submitJson.output?.results?.[0]?.url;
      if (directUrl) return finalizeByokWhiteBg(await args.cloud.downloadUrlToFile(directUrl, destPath));
      const taskId = submitJson.output?.task_id;
      if (!taskId) throw new Error(`${provider.name} 未返回任务 ID`);
      for (let i = 0; i < 120; i += 1) {
        await sleep(this.pollIntervalMs);
        const pollResp = await fetch(`${base}/tasks/${encodeURIComponent(taskId)}`, {
          headers: { Authorization: `Bearer ${provider.apiKey}` },
        });
        if (!pollResp.ok) continue;
        const pollJson = (await pollResp.json()) as {
          output?: { task_status?: string; results?: Array<{ url?: string }>; message?: string };
        };
        const status = String(pollJson.output?.task_status || '').toUpperCase();
        if (status === 'SUCCEEDED' && pollJson.output?.results?.[0]?.url) {
          return finalizeByokWhiteBg(await args.cloud.downloadUrlToFile(pollJson.output.results[0].url, destPath));
        }
        if (status === 'FAILED' || status === 'CANCELED') {
          throw new Error(`${provider.name} 生图失败：${pollJson.output?.message || status}`);
        }
      }
      throw new Error(`${provider.name} 生图轮询超时`);
    }

    // 6. Volcengine Ark / Seedream Official Image (supports reference image / multi-image)
    if (provider.protocol === 'volc_image') {
      if (!provider.apiKey) throw new Error(`请先在「模型设置」里填入 ${provider.name} 的 API Key`);
      const base = provider.baseUrl.replace(/\/+$/, '');
      const validRefs = args.refImagePaths.filter((p) => p && fs.existsSync(p));
      const size =
        args.aspectRatio === '16:9'
          ? '1280x720'
          : args.aspectRatio === '4:3'
            ? '1152x864'
            : args.aspectRatio === '1:1'
              ? '1024x1024'
              : args.aspectRatio === '3:4'
                ? '864x1152'
                : '720x1280';
      const body: Record<string, unknown> = {
        model: model.id,
        prompt: args.prompt,
        size,
        response_format: 'b64_json',
      };
      if (validRefs.length === 1) {
        body.image = fileToDataUrl(validRefs[0]);
      } else if (validRefs.length > 1) {
        body.image = validRefs.slice(0, 4).map((p) => fileToDataUrl(p));
      }
      const resp = await fetch(`${base}/images/generations`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!resp.ok) throw new Error(`${provider.name} 生图失败 (HTTP ${resp.status}): ${(await resp.text()).slice(0, 220)}`);
      const json = (await resp.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
      const first = json.data?.[0];
      if (first?.b64_json) {
        const buf = Buffer.from(first.b64_json, 'base64');
        fs.writeFileSync(destPath, buf);
        return finalizeByokWhiteBg({ localPath: destPath, sizeBytes: buf.length });
      }
      if (first?.url) return finalizeByokWhiteBg(await args.cloud.downloadUrlToFile(first.url, destPath));
      throw new Error(`${provider.name} 未返回图片链接或数据`);
    }

    // 7. OpenAI / Compatible Image (covers OpenAI & Custom Relays)
    if (!provider.apiKey) throw new Error(`请先在「模型设置」里填入 ${provider.name} 的 API Key`);
    const base = provider.baseUrl.replace(/\/+$/, '');
    const size =
      args.aspectRatio === '16:9' || args.aspectRatio === '4:3'
        ? '1536x1024'
        : args.aspectRatio === '1:1'
          ? '1024x1024'
          : '1024x1536';
    let resp: Response;
    const validRefs = args.refImagePaths.filter((p) => p && fs.existsSync(p));
    if (validRefs.length > 0 && provider.protocol === 'openai_image') {
      const form = new FormData();
      form.append('model', model.id);
      form.append('prompt', args.prompt);
      form.append('size', size);
      for (const refPath of validRefs.slice(0, 4)) {
        const blob = new Blob([fs.readFileSync(refPath)], { type: detectImageMime(refPath) });
        form.append('image[]', blob, path.basename(refPath));
      }
      resp = await fetch(`${base}/images/edits`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${provider.apiKey}` },
        body: form,
      });
      // Fallback to /images/generations if relay doesn't implement /images/edits
      if (resp.status === 404 || resp.status === 405) {
        resp = await fetch(`${base}/images/generations`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: model.id, prompt: args.prompt, size, n: 1 }),
        });
      }
    } else {
      resp = await fetch(`${base}/images/generations`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model.id, prompt: args.prompt, size, n: 1 }),
      });
    }
    if (!resp.ok) throw new Error(`${provider.name} 生图失败 (HTTP ${resp.status}): ${(await resp.text()).slice(0, 220)}`);
    const json = (await resp.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
    const first = json.data?.[0];
    if (first?.b64_json) {
      const buf = Buffer.from(first.b64_json, 'base64');
      fs.writeFileSync(destPath, buf);
      return finalizeByokWhiteBg({ localPath: destPath, sizeBytes: buf.length });
    }
    if (first?.url) {
      return finalizeByokWhiteBg(await args.cloud.downloadUrlToFile(first.url, destPath));
    }
    throw new Error(`${provider.name} 未返回图片链接或数据`);
  }

  async generateVideo(args: {
    modelKey?: string;
    cloud: CloudApiClient;
    uploadImageCached: (localPath: string) => Promise<string>;
    prompt: string;
    duration: number;
    aspectRatio: string;
    refImagePaths: string[];
    refOssKeys?: string[];
    workDir: string;
    filename: string;
    requestId?: string;
  }): Promise<{ localPath: string; sizeBytes: number; ossKey?: string }> {
    const st = this.load();
    const resolved = this.resolveModel(args.modelKey || st.activeVideoKey);
    if (!resolved || resolved.provider.category !== 'video') throw new Error('项目模型不可用，请重新选择模型');
    const { provider, model } = resolved;
    const destPath = path.join(args.workDir, '04_videos', path.basename(args.filename));
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    // 1. Official Studio Video Pool (reuses valid Seoul OSS keys, auto-reuploads locally if expired 404/NoSuchKey)
    if (provider.protocol === 'studio_official_video') {
      const submitWithKeys = async (useExistingKeys: boolean, reqSuffix = ''): Promise<{ localPath: string; sizeBytes: number; ossKey?: string }> => {
        const refKeys: string[] = [];
        for (let i = 0; i < args.refImagePaths.length; i += 1) {
          const existingKey = useExistingKeys ? args.refOssKeys?.[i] : '';
          if (existingKey) {
            refKeys.push(existingKey);
          } else if (args.refImagePaths[i] && fs.existsSync(args.refImagePaths[i])) {
            refKeys.push(await args.uploadImageCached(args.refImagePaths[i]));
          } else {
            // 不能静默跳过：跳过会让后面的图整体前移，和提示词里的 <Picture N> 对不上
            throw new Error(`第 ${i + 1} 张参考图文件不存在：${path.basename(args.refImagePaths[i] || '')}，请先在第 2 步重新生成或上传`);
          }
        }
        if (!refKeys.length) throw new Error('至少需要 1 张参考图才能生成视频');
        const resolution = '768p';
        const baseReq = args.requestId || `vid_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
        const reqId = `${baseReq}${reqSuffix}`;
        const created = (await args.cloud.submitOfficialVideo({
          request_id: reqId,
          prompt: args.prompt,
          duration: Math.max(4, Math.min(15, Math.round(args.duration || 10))),
          aspect_ratio: args.aspectRatio || '9:16',
          resolution,
          ref_image_oss_keys: refKeys.slice(0, 9),
        })) as { job_id: string };
        return this.pollOfficialMediaJob(args.cloud, created.job_id, destPath, 35);
      };

      const hasCachedKeys = Boolean(args.refOssKeys?.some(Boolean));
      try {
        return await submitWithKeys(hasCachedKeys);
      } catch (err) {
        const msg = String(err);
        if (hasCachedKeys && msg.includes('NoSuchKey') && msg.includes('积分已自动退回')) {
          return await submitWithKeys(false, '_reup');
        }
        throw err;
      }
    }

    // 2. Local ComfyUI Video Workflow Engine
    if (provider.protocol === 'comfyui_workflow') {
      return this.runComfyUiWorkflow(provider, {
        prompt: args.prompt,
        duration: args.duration,
        aspectRatio: args.aspectRatio,
        refImagePaths: args.refImagePaths,
        destPath,
        expectKind: 'video',
      });
    }

    // 3. RunningHub Video Workflow / App Engine
    if (provider.protocol === 'runninghub_workflow') {
      return this.runRunningHubWorkflow(provider, {
        prompt: args.prompt,
        duration: args.duration,
        aspectRatio: args.aspectRatio,
        refImagePaths: args.refImagePaths,
        destPath,
      });
    }

    // 4. Official Third-Party Video Vendors & Generic Async REST Video Providers
    if (!provider.apiKey) throw new Error(`请先在「模型设置」里填入 ${provider.name} 的 API Key`);
    const base = provider.baseUrl.replace(/\/+$/, '');
    const validRefs = args.refImagePaths.filter((p) => p && fs.existsSync(p));
    const refDataUrls = validRefs.slice(0, 9).map((p) => fileToDataUrl(p));
    const dur = Math.max(4, Math.min(15, Math.round(args.duration || 10)));
    const aspect = args.aspectRatio || '9:16';

    // 4a. MiniMax Official Async Video API (/video_generation -> /query/video_generation -> /files/retrieve)
    if (provider.protocol === 'minimax_async') {
      const payload: Record<string, unknown> = {
        model: model.id,
        prompt: args.prompt,
        duration: dur,
        resolution: '768P',
      };
      if (refDataUrls[0]) payload.first_frame_image = refDataUrls[0];
      if (refDataUrls.length > 1) {
        payload.subject_reference = [{ type: 'character', image: refDataUrls }];
      }
      const submitResp = await fetch(`${base}/video_generation`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!submitResp.ok) {
        throw new Error(`${provider.name} 提交生视频失败 (HTTP ${submitResp.status}): ${(await submitResp.text()).slice(0, 220)}`);
      }
      const submitJson = (await submitResp.json()) as {
        task_id?: string;
        base_resp?: { status_code?: number; status_msg?: string };
      };
      if (submitJson.base_resp?.status_code && submitJson.base_resp.status_code !== 0) {
        throw new Error(`${provider.name} 提交失败：${submitJson.base_resp.status_msg || submitJson.base_resp.status_code}`);
      }
      const taskId = submitJson.task_id;
      if (!taskId) throw new Error(`${provider.name} 未返回 task_id`);

      for (let i = 0; i < 180; i += 1) {
        await sleep(this.pollIntervalMs);
        const pollResp = await fetch(`${base}/query/video_generation?task_id=${encodeURIComponent(taskId)}`, {
          headers: { Authorization: `Bearer ${provider.apiKey}` },
        });
        if (!pollResp.ok) continue;
        const pollJson = (await pollResp.json()) as {
          status?: string;
          file_id?: string;
          video_url?: string;
          base_resp?: { status_msg?: string };
        };
        const stLower = String(pollJson.status || '').toLowerCase();
        if (stLower === 'success' || stLower === 'succeeded') {
          if (pollJson.video_url) return args.cloud.downloadUrlToFile(pollJson.video_url, destPath);
          if (!pollJson.file_id) throw new Error(`${provider.name} 已完成但缺少 file_id`);
          const retResp = await fetch(`${base}/files/retrieve?file_id=${encodeURIComponent(pollJson.file_id)}`, {
            headers: { Authorization: `Bearer ${provider.apiKey}` },
          });
          if (!retResp.ok) throw new Error(`${provider.name} 获取成片地址失败 (HTTP ${retResp.status})`);
          const retJson = (await retResp.json()) as { file?: { download_url?: string } };
          const dlUrl = retJson.file?.download_url;
          if (!dlUrl) throw new Error(`${provider.name} 未返回 download_url`);
          return args.cloud.downloadUrlToFile(dlUrl, destPath);
        }
        if (stLower === 'fail' || stLower === 'failed') {
          throw new Error(`${provider.name} 生成失败：${pollJson.base_resp?.status_msg || '上游返回失败'}`);
        }
      }
      throw new Error(`${provider.name} 视频生成轮询超时`);
    }

    // 4b. Volcengine Ark / Seedance Official API (/contents/generations/tasks)
    if (provider.protocol === 'seedance_v2') {
      const content: Array<Record<string, unknown>> = [
        { type: 'text', text: `${args.prompt} --ratio ${aspect} --dur ${dur}` },
      ];
      refDataUrls.forEach((url, idx) => {
        content.push({
          type: 'image_url',
          image_url: { url },
          role: idx === 0 && refDataUrls.length === 1 ? 'first_frame' : 'reference_image',
        });
      });
      const submitResp = await fetch(`${base}/contents/generations/tasks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model.id, content }),
      });
      if (!submitResp.ok) {
        throw new Error(`${provider.name} 提交生视频失败 (HTTP ${submitResp.status}): ${(await submitResp.text()).slice(0, 220)}`);
      }
      const submitJson = (await submitResp.json()) as { id?: string; task_id?: string };
      const taskId = submitJson.id || submitJson.task_id;
      if (!taskId) throw new Error(`${provider.name} 未返回任务 ID`);

      for (let i = 0; i < 180; i += 1) {
        await sleep(this.pollIntervalMs);
        const pollResp = await fetch(`${base}/contents/generations/tasks/${encodeURIComponent(taskId)}`, {
          headers: { Authorization: `Bearer ${provider.apiKey}` },
        });
        if (!pollResp.ok) continue;
        const pollJson = (await pollResp.json()) as {
          status?: string;
          content?: { video_url?: string };
          error?: { message?: string } | string;
        };
        const stLower = String(pollJson.status || '').toLowerCase();
        if (stLower === 'succeeded' && pollJson.content?.video_url) {
          return args.cloud.downloadUrlToFile(pollJson.content.video_url, destPath);
        }
        if (stLower === 'failed' || stLower === 'cancelled' || stLower === 'expired') {
          const msg = typeof pollJson.error === 'string' ? pollJson.error : pollJson.error?.message;
          throw new Error(`${provider.name} 生成失败：${msg || stLower}`);
        }
      }
      throw new Error(`${provider.name} 视频生成轮询超时`);
    }

    // 4c. Aliyun DashScope Official Async Video API (Wan I2V/R2V)
    if (provider.protocol === 'dashscope_async') {
      const input: Record<string, unknown> = { prompt: args.prompt };
      if (refDataUrls[0]) input.img_url = refDataUrls[0];
      if (refDataUrls.length > 1) input.ref_images_url = refDataUrls.slice(0, 4);
      const submitResp = await fetch(`${base}/services/aigc/video-generation/video-synthesis`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json',
          'X-DashScope-Async': 'enable',
        },
        body: JSON.stringify({
          model: model.id,
          input,
          parameters: { resolution: '720P', duration: dur },
        }),
      });
      if (!submitResp.ok) {
        throw new Error(`${provider.name} 提交生视频失败 (HTTP ${submitResp.status}): ${(await submitResp.text()).slice(0, 220)}`);
      }
      const submitJson = (await submitResp.json()) as { output?: { task_id?: string }; message?: string };
      const taskId = submitJson.output?.task_id;
      if (!taskId) throw new Error(`${provider.name} 未返回任务 ID：${submitJson.message || ''}`);

      for (let i = 0; i < 180; i += 1) {
        await sleep(this.pollIntervalMs);
        const pollResp = await fetch(`${base}/tasks/${encodeURIComponent(taskId)}`, {
          headers: { Authorization: `Bearer ${provider.apiKey}` },
        });
        if (!pollResp.ok) continue;
        const pollJson = (await pollResp.json()) as {
          output?: { task_status?: string; video_url?: string; message?: string };
        };
        const status = String(pollJson.output?.task_status || '').toUpperCase();
        if (status === 'SUCCEEDED' && pollJson.output?.video_url) {
          return args.cloud.downloadUrlToFile(pollJson.output.video_url, destPath);
        }
        if (status === 'FAILED' || status === 'CANCELED') {
          throw new Error(`${provider.name} 生成失败：${pollJson.output?.message || status}`);
        }
      }
      throw new Error(`${provider.name} 视频生成轮询超时`);
    }

    // 4d. Kling Official Async Video API (/videos/image2video or /videos/text2video)
    if (provider.protocol === 'kling_async') {
      const hasRef = validRefs.length > 0;
      const endpoint = hasRef ? 'image2video' : 'text2video';
      const payload: Record<string, unknown> = {
        model_name: model.id,
        prompt: args.prompt,
        duration: String(dur <= 5 ? 5 : 10),
        aspect_ratio: aspect,
      };
      if (validRefs[0]) payload.image = fileToRawBase64(validRefs[0]).base64;
      if (validRefs[1]) payload.image_tail = fileToRawBase64(validRefs[1]).base64;

      const submitResp = await fetch(`${base}/videos/${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!submitResp.ok) {
        throw new Error(`${provider.name} 提交生视频失败 (HTTP ${submitResp.status}): ${(await submitResp.text()).slice(0, 220)}`);
      }
      const submitJson = (await submitResp.json()) as { data?: { task_id?: string }; message?: string };
      const taskId = submitJson.data?.task_id;
      if (!taskId) throw new Error(`${provider.name} 未返回 task_id：${submitJson.message || ''}`);

      for (let i = 0; i < 180; i += 1) {
        await sleep(this.pollIntervalMs);
        const pollResp = await fetch(`${base}/videos/${endpoint}/${encodeURIComponent(taskId)}`, {
          headers: { Authorization: `Bearer ${provider.apiKey}` },
        });
        if (!pollResp.ok) continue;
        const pollJson = (await pollResp.json()) as {
          data?: { task_status?: string; task_status_msg?: string; task_result?: { videos?: Array<{ url?: string }> } };
        };
        const stLower = String(pollJson.data?.task_status || '').toLowerCase();
        if (stLower === 'succeed' || stLower === 'succeeded') {
          const vUrl = pollJson.data?.task_result?.videos?.[0]?.url;
          if (!vUrl) throw new Error(`${provider.name} 已完成但缺少视频链接`);
          return args.cloud.downloadUrlToFile(vUrl, destPath);
        }
        if (stLower === 'failed') {
          throw new Error(`${provider.name} 生成失败：${pollJson.data?.task_status_msg || '上游返回失败'}`);
        }
      }
      throw new Error(`${provider.name} 视频生成轮询超时`);
    }

    // 4e. Google Veo Official Long-Running Operation API (:predictLongRunning)
    if (provider.protocol === 'google_veo') {
      const instance: Record<string, unknown> = { prompt: args.prompt };
      if (validRefs[0]) {
        const raw = fileToRawBase64(validRefs[0]);
        instance.image = { bytesBase64Encoded: raw.base64, mimeType: raw.mime };
      }
      const submitResp = await fetch(`${base}/models/${model.id}:predictLongRunning`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': provider.apiKey },
        body: JSON.stringify({
          instances: [instance],
          parameters: {
            aspectRatio: aspect,
            durationSeconds: Math.max(4, Math.min(8, dur)),
          },
        }),
      });
      if (!submitResp.ok) {
        throw new Error(`${provider.name} 提交生视频失败 (HTTP ${submitResp.status}): ${(await submitResp.text()).slice(0, 220)}`);
      }
      const opInit = (await submitResp.json()) as { name?: string };
      const opName = opInit.name;
      if (!opName) throw new Error(`${provider.name} 未返回长任务操作名`);

      for (let i = 0; i < 180; i += 1) {
        await sleep(this.pollIntervalMs);
        const opUrl = opName.startsWith('http') ? opName : `${base}/${opName.replace(/^\/+/, '')}`;
        const pollResp = await fetch(opUrl, { headers: { 'x-goog-api-key': provider.apiKey } });
        if (!pollResp.ok) continue;
        const opJson = (await pollResp.json()) as {
          done?: boolean;
          error?: { message?: string };
          response?: {
            generateVideoResponse?: { generatedSamples?: Array<{ video?: { uri?: string } }> };
            videos?: Array<{ uri?: string }>;
          };
        };
        if (!opJson.done) continue;
        if (opJson.error) throw new Error(`${provider.name} 生成失败：${opJson.error.message || '上游错误'}`);
        const videoUri =
          opJson.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri ||
          opJson.response?.videos?.[0]?.uri;
        if (!videoUri) throw new Error(`${provider.name} 已完成但缺少视频 URI`);
        const dlResp = await fetch(videoUri, { headers: { 'x-goog-api-key': provider.apiKey } });
        if (!dlResp.ok) throw new Error(`${provider.name} 下载成片失败 (HTTP ${dlResp.status})`);
        const buf = Buffer.from(await dlResp.arrayBuffer());
        fs.writeFileSync(destPath, buf);
        return { localPath: destPath, sizeBytes: buf.length };
      }
      throw new Error(`${provider.name} 视频生成轮询超时`);
    }

    // 4f. Generic Async REST Video Providers (Custom Relays)
    const submitResp = await fetch(`${base}/videos/generations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model.id,
        prompt: args.prompt,
        duration: dur,
        aspect_ratio: aspect,
        image_url: refDataUrls[0],
        reference_images: refDataUrls,
      }),
    });
    if (!submitResp.ok) {
      throw new Error(`${provider.name} 提交生视频失败 (HTTP ${submitResp.status}): ${(await submitResp.text()).slice(0, 220)}`);
    }
    const submitData = (await submitResp.json()) as { id?: string; task_id?: string; data?: { url?: string }; url?: string };
    const directUrl = submitData.url || submitData.data?.url;
    if (directUrl) {
      return args.cloud.downloadUrlToFile(directUrl, destPath);
    }
    const taskId = submitData.id || submitData.task_id;
    if (!taskId) throw new Error(`${provider.name} 未返回任务 ID`);

    for (let i = 0; i < 180; i += 1) {
      await sleep(this.pollIntervalMs);
      const poll = await fetch(`${base}/videos/generations/${encodeURIComponent(taskId)}`, {
        headers: { Authorization: `Bearer ${provider.apiKey}` },
      });
      if (!poll.ok) continue;
      const body = (await poll.json()) as {
        status?: string;
        url?: string;
        video_url?: string;
        output?: { video_url?: string };
        error?: string;
      };
      const stLower = String(body.status || '').toLowerCase();
      const outUrl = body.video_url || body.url || body.output?.video_url;
      if ((stLower === 'succeeded' || stLower === 'completed') && outUrl) {
        return args.cloud.downloadUrlToFile(outUrl, destPath);
      }
      if (stLower === 'failed' || stLower === 'error') {
        throw new Error(`${provider.name} 生成失败：${body.error || '上游返回失败'}`);
      }
    }
    throw new Error(`${provider.name} 视频生成轮询超时`);
  }

  private async pollOfficialMediaJob(
    cloud: CloudApiClient,
    jobId: string,
    destPath: string,
    waitMinutes = 16,
  ): Promise<{ localPath: string; sizeBytes: number; ossKey?: string }> {
    let consecutiveNetErrors = 0;
    // The cloud can poll a video for 30 minutes, plus queue and transfer time.
    const deadline = Date.now() + waitMinutes * 60_000;
    while (Date.now() < deadline) {
      let job: {
        status: string;
        download_url?: string | null;
        output_oss_key?: string | null;
        error_msg?: string | null;
      };
      try {
        job = (await cloud.getMediaJob(jobId)) as typeof job;
        consecutiveNetErrors = 0;
      } catch (err) {
        const msg = String(err || '');
        const isNet = /fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|socket|network|timeout|超时|HTTP 50[234]|HTTP 52\d/i.test(msg);
        if (isNet && consecutiveNetErrors < 8) {
          consecutiveNetErrors += 1;
          await sleep(4000);
          continue;
        }
        throw err;
      }
      if (job.status === 'succeeded' && job.download_url) {
        const dl = await cloud.downloadUrlToFile(job.download_url, destPath);
        return { ...dl, ossKey: job.output_oss_key || undefined };
      }
      if (job.status === 'failed') {
        throw new Error(`生成失败（积分已自动退回）：${job.error_msg || '上游错误'}`);
      }
      if (job.status === 'unknown') {
        throw new Error(`任务状态待核对：${job.error_msg || jobId}`);
      }
      await sleep(4000);
    }
    throw new Error('等待生成超时，请稍后重试');
  }

  private async runComfyUiWorkflow(
    provider: ProviderConfig,
    opts: {
      prompt: string;
      duration?: number;
      aspectRatio?: string;
      refImagePaths: string[];
      destPath: string;
      expectKind: 'image' | 'video';
    },
  ): Promise<{ localPath: string; sizeBytes: number }> {
    if (!provider.workflowPath || !fs.existsSync(provider.workflowPath)) {
      throw new Error(`请先在「模型设置 → ${provider.name}」里选择本地工作流文件`);
    }
    const base = provider.baseUrl.replace(/\/+$/, '');
    const graph = JSON.parse(fs.readFileSync(provider.workflowPath, 'utf8')) as Record<
      string,
      { inputs?: Record<string, unknown> }
    >;

    // Upload reference images into ComfyUI /upload/image
    const uploadedNames: string[] = [];
    for (const refPath of opts.refImagePaths.slice(0, 9)) {
      if (!refPath || !fs.existsSync(refPath)) continue;
      const form = new FormData();
      form.append('image', new Blob([fs.readFileSync(refPath)], { type: 'image/png' }), path.basename(refPath));
      form.append('overwrite', 'true');
      const upResp = await fetch(`${base}/upload/image`, { method: 'POST', body: form });
      if (!upResp.ok) throw new Error(`上传参考图到 ComfyUI 失败 (HTTP ${upResp.status})`);
      const upJson = (await upResp.json()) as { name?: string };
      if (upJson.name) uploadedNames.push(upJson.name);
    }

    // Apply user's nodeMappings
    for (const m of provider.nodeMappings || []) {
      const node = graph[m.nodeId];
      if (!node || !node.inputs || !m.field) continue;
      if (m.slot === 'prompt') node.inputs[m.field] = opts.prompt;
      else if (m.slot === 'duration' && opts.duration) node.inputs[m.field] = Math.round(opts.duration);
      else if (m.slot === 'aspect_ratio' && opts.aspectRatio) node.inputs[m.field] = opts.aspectRatio;
      else if (m.slot === 'seed') node.inputs[m.field] = Math.floor(Math.random() * 1_000_000_000);
      else if (m.slot.startsWith('ref_image_')) {
        const idx = Math.max(0, Number(m.slot.replace('ref_image_', '')) - 1);
        if (uploadedNames[idx]) node.inputs[m.field] = uploadedNames[idx];
      }
    }

    const clientId = crypto.randomBytes(8).toString('hex');
    const queueResp = await fetch(`${base}/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: graph, client_id: clientId }),
    });
    if (!queueResp.ok) {
      throw new Error(`ComfyUI 提交任务失败 (HTTP ${queueResp.status}): ${(await queueResp.text()).slice(0, 200)}`);
    }
    const { prompt_id } = (await queueResp.json()) as { prompt_id?: string };
    if (!prompt_id) throw new Error('ComfyUI 未返回 prompt_id');

    for (let i = 0; i < 360; i += 1) {
      await sleep(Math.min(2500, this.pollIntervalMs));
      const histResp = await fetch(`${base}/history/${prompt_id}`);
      if (!histResp.ok) continue;
      const hist = (await histResp.json()) as Record<
        string,
        {
          outputs?: Record<
            string,
            {
              images?: Array<{ filename: string; subfolder?: string; type?: string }>;
              gifs?: Array<{ filename: string; subfolder?: string; type?: string }>;
              videos?: Array<{ filename: string; subfolder?: string; type?: string }>;
            }
          >;
        }
      >;
      const outputs = hist[prompt_id]?.outputs;
      if (!outputs) continue;
      for (const nodeOut of Object.values(outputs)) {
        const media = (
          opts.expectKind === 'video'
            ? nodeOut.videos || nodeOut.gifs || nodeOut.images
            : nodeOut.images || nodeOut.gifs || nodeOut.videos
        )?.[0];
        if (media?.filename) {
          const qs = new URLSearchParams({
            filename: media.filename,
            subfolder: media.subfolder || '',
            type: media.type || 'output',
          });
          const dlResp = await fetch(`${base}/view?${qs.toString()}`);
          if (!dlResp.ok) throw new Error(`从 ComfyUI 下载产物失败 (HTTP ${dlResp.status})`);
          const buf = Buffer.from(await dlResp.arrayBuffer());
          fs.writeFileSync(opts.destPath, buf);
          return { localPath: opts.destPath, sizeBytes: buf.length };
        }
      }
    }
    throw new Error('ComfyUI 执行超时');
  }

  private async runRunningHubWorkflow(
    provider: ProviderConfig,
    opts: {
      prompt: string;
      duration?: number;
      aspectRatio?: string;
      refImagePaths: string[];
      destPath: string;
    },
  ): Promise<{ localPath: string; sizeBytes: number }> {
    if (!provider.apiKey || !provider.appId) {
      throw new Error(`请先在「模型设置 → ${provider.name}」填入 API Key 和 App ID`);
    }
    const base = provider.baseUrl.replace(/\/+$/, '');
    const uploadedFiles: string[] = [];
    for (const refPath of opts.refImagePaths.slice(0, 9)) {
      if (!refPath || !fs.existsSync(refPath)) continue;
      const form = new FormData();
      form.append('apiKey', provider.apiKey);
      form.append('fileType', 'image');
      form.append('file', new Blob([fs.readFileSync(refPath)], { type: 'image/png' }), path.basename(refPath));
      const up = await fetch(`${base}/task/openapi/upload`, { method: 'POST', body: form });
      const upData = (await up.json().catch(() => ({}))) as { data?: { fileName?: string } };
      if (upData.data?.fileName) uploadedFiles.push(upData.data.fileName);
    }

    const nodeInfoList: Array<{ nodeId: string; fieldName: string; fieldValue: string }> = [];
    for (const m of provider.nodeMappings || []) {
      if (!m.nodeId || !m.field) continue;
      if (m.slot === 'prompt') {
        nodeInfoList.push({ nodeId: m.nodeId, fieldName: m.field, fieldValue: opts.prompt });
      } else if (m.slot === 'duration' && opts.duration) {
        nodeInfoList.push({ nodeId: m.nodeId, fieldName: m.field, fieldValue: String(Math.round(opts.duration)) });
      } else if (m.slot === 'aspect_ratio' && opts.aspectRatio) {
        nodeInfoList.push({ nodeId: m.nodeId, fieldName: m.field, fieldValue: opts.aspectRatio });
      } else if (m.slot.startsWith('ref_image_')) {
        const idx = Math.max(0, Number(m.slot.replace('ref_image_', '')) - 1);
        if (uploadedFiles[idx]) {
          nodeInfoList.push({ nodeId: m.nodeId, fieldName: m.field, fieldValue: uploadedFiles[idx] });
        }
      }
    }

    const runResp = await fetch(`${base}/task/openapi/ai-app/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: provider.apiKey, webappId: provider.appId, nodeInfoList }),
    });
    const runData = (await runResp.json().catch(() => ({}))) as { code?: number; msg?: string; data?: { taskId?: string } };
    const taskId = runData.data?.taskId;
    if (!taskId) throw new Error(`RunningHub 提交失败：${runData.msg || `HTTP ${runResp.status}`}`);

    for (let i = 0; i < 240; i += 1) {
      await sleep(5000);
      const stResp = await fetch(`${base}/task/openapi/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: provider.apiKey, taskId }),
      });
      const stJson = (await stResp.json().catch(() => ({}))) as { data?: string };
      const st = String(stJson.data || '').toUpperCase();
      if (st === 'SUCCESS') {
        const outResp = await fetch(`${base}/task/openapi/outputs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: provider.apiKey, taskId }),
        });
        const outJson = (await outResp.json().catch(() => ({}))) as { data?: Array<{ fileUrl?: string }> };
        const fileUrl = outJson.data?.[0]?.fileUrl;
        if (!fileUrl) throw new Error('RunningHub 未返回产物下载链接');
        const dlResp = await fetch(fileUrl);
        if (!dlResp.ok) throw new Error(`下载 RunningHub 产物失败 (HTTP ${dlResp.status})`);
        const buf = Buffer.from(await dlResp.arrayBuffer());
        fs.writeFileSync(opts.destPath, buf);
        return { localPath: opts.destPath, sizeBytes: buf.length };
      }
      if (st === 'FAILED') throw new Error('RunningHub 执行失败');
    }
    throw new Error('RunningHub 轮询超时');
  }
}
