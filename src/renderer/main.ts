import './example';
import { missingSegments, analysisCost, shouldKeepRequestId, studioStatus, statusLabel, syncSelection, type StudioStatus } from '../shared/studio';
import type { TkDesktopApi } from '../preload/index';
import { createSemaphore, resolveVideoConcurrency, runReferenceBatch, runWithConcurrency } from '../shared/concurrency';
import {
  assembleProductSwapWhiteEditInputs,
  isWhiteBgRefJobMode,
  selectMatchedProductImages,
} from '../shared/refInputs';
import {
  buildCleanStoryboardModel,
  parseSubjectCatalog,
  renderH3PromptRichHtml,
  roleToShortLabel,
  serializePromptEditor,
  type RefVisualInfo,
} from './promptView';

declare global {
  interface Window {
    tkApi: TkDesktopApi;
  }
}

type ModelCategory = 'image' | 'video';
type ProviderGroup = 'studio_official' | 'workflow_engine' | 'vendor_official' | 'custom';
type PromptDialect = 'minimax_h3' | 'seedance_20' | 'seedance_25' | 'wan_30' | 'img';
type VideoAspectOverride = 'follow' | '9:16' | '16:9' | '1:1' | '3:4' | '4:3';

interface ProductAngleItem {
  index: number;
  label: string;
  best_for?: string;
}

interface PromptHistoryEntry {
  ts: string;
  source: 'compile' | 'manual' | 'ai';
  prompt: string;
  note?: string;
}

interface L0QcIssue {
  code: string;
  level: 'warn' | 'fail';
  message: string;
}

interface L0QcMetrics {
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  meanVolumeDb: number | null;
  whiteFlashCount: number;
  blackFrameCount: number;
  whiteFlashTimes?: number[];
  blackFrameTimes?: number[];
}

interface L0QcResult {
  passed: boolean;
  level: 'pass' | 'warn' | 'fail';
  issues: L0QcIssue[];
  metrics: L0QcMetrics;
  checkedAt: string;
}

interface NodeMapping {
  slot: string;
  label: string;
  nodeId: string;
  field: string;
}

interface ProviderModel {
  id: string;
  name: string;
  kind: ModelCategory;
  dialect: PromptDialect;
  meta: string;
}

interface ProviderConfig {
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
  workflowPath?: string;
  workflowName?: string;
  appId?: string;
  nodeMappings?: NodeMapping[];
  models: ProviderModel[];
}

interface ProvidersState {
  activeImageKey: string;
  activeVideoKey: string;
  providers: ProviderConfig[];
}

interface StoredRefJob {
  index: number;
  is_scene_first_frame?: boolean;
  role?: string;
  prompt?: string;
  mode?: string;
  use_source_image?: boolean;
  source_frame_sec?: number;
  cover_flash_skipped?: boolean;
  effective_start_sec?: number;
  rolled_character_summary?: string;
  new_scene_summary?: string;
  background_actors?: string[];
  product_image_index?: number;
  angle_label?: string;
}

interface ProjectRecord {
  jobId: string;
  groupId?: string;
  groupItemId?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  workDir: string;
  sourceVideoPath: string;
  sourceHash?: string;
  analysisUsage?: { cache_hit?: string; stages?: Array<{
    stage: string; input_tokens?: number; output_tokens?: number; elapsed_sec: number;
  }> };
  proxyVideoPath: string;
  audioPath: string | null;
  firstFramePath: string;
  hookContactSheetPath: string;
  fullSheetPath?: string;
  durationSec: number;
  aspectRatio: string;
  zhAspectLabel: string;
  videoAspectOverride?: VideoAspectOverride;
  width: number;
  height: number;
  fps: number;
  cuts: number[];
  tier: 'efficiency' | 'quality';
  targetLanguage?: string;
  swapProductName: string;
  swapProductNote: string;
  productImages: string[];
  productAngles?: ProductAngleItem[];
  cloudTaskId: string;
  cloudStatus: string;
  cloudOutput: Record<string, unknown> | null;
  refJobs: StoredRefJob[];
  localRefFiles: Record<number, string>;
  refOssKeys: Record<number, string>;
  generatedSegVideos: Record<number, string>;
  segVideoVersions: Record<number, string[]>;
  l0QcBySeg?: Record<number, L0QcResult>;
  qcResults?: Record<number, Record<string, unknown>>;
  customPrompts?: Record<number, string>;
  promptHistory?: Record<number, PromptHistoryEntry[]>;
  finalVideoPath: string;
  jianyingDraftDir?: string;
  currentStep: number;
  completedSteps: number[];
  status: 'draft' | 'running' | 'paused' | 'completed' | 'failed';
  lastError: string;
  reqSeq?: Record<string, number>;
  refsApprovedForVideo?: boolean;
  awaitingReview?: boolean;
  pauseAfterRefs?: boolean;
  serialRefs?: boolean;
  imageModelKey?: string;
  videoModelKey?: string;
}

interface PrecheckIssueItem {
  code: string;
  detail: string;
  severity?: 'error' | 'warning';
  segment_index?: number;
}

interface CompiledSegment {
  index: number;
  source_start: number;
  source_end: number;
  duration: number;
  refs: number[];
  prompts: Record<string, string>;
  precheck: {
    ok: boolean;
    errors: PrecheckIssueItem[];
    warnings?: PrecheckIssueItem[];
  };
}

interface CompiledResult {
  segments: CompiledSegment[];
  all_prechecks_ok: boolean;
  pack_precheck?: {
    ok: boolean;
    errors: PrecheckIssueItem[];
    warnings: PrecheckIssueItem[];
  };
}

interface StagedVideo {
  path: string;
  name: string;
}

interface CreateOpts {
  pauseAfterRefs: boolean;
  serialRefs: boolean;
  imageModelKey: string;
  videoModelKey: string;
  tier: 'efficiency' | 'quality';
  targetLanguage: string;
  videoAspectOverride: VideoAspectOverride;
  swapName: string;
  swapNote: string;
  productImages: string[];
  productAngles: ProductAngleItem[];
  groupId?: string;
}

type EntryState = 'queued' | 'running' | 'done' | 'failed' | 'paused';

interface RunEntry {
  pause?: boolean;
  groupId?: string;
  itemId?: string;
  key: string;
  title: string;
  stagedPath?: string;
  opts?: CreateOpts;
  jobId?: string;
  state: EntryState;
  stepText: string;
  pct: number;
  since: number;
  error: string;
}

interface BusyInfo {
  text: string;
  since: number;
}

class PausedError extends Error {
  constructor() {
    super('已暂停');
  }
}

const OFFICIAL_IMAGE_KEY = 'haoge-official-image::official-img-2k';
const OFFICIAL_VIDEO_KEY = 'haoge-official-video::official-h3-768p';
const BATCH_CONCURRENCY = 10;
const STAGED_COLLAPSE_LIMIT = 18;

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

// ---------------- App State ----------------
let currentPage = 'home';
let providersState: ProvidersState = {
  activeImageKey: OFFICIAL_IMAGE_KEY,
  activeVideoKey: OFFICIAL_VIDEO_KEY,
  providers: [],
};
let settingsCategory: ModelCategory = 'image';
let selectedProviderId = 'haoge-official-image';
let addModelTargetProviderId = '';

let stagedVideos: StagedVideo[] = [];
let stagedExpanded = false;
const stagedStatus = new Map<string, string>(); // path -> 状态文字（准备中/已建好/失败）
let stagedPreparing = false;
let stagedProductImages: string[] = [];
let stagedProductAngles: string[] = [];

let reswapModalImages: string[] = [];
let reswapModalAngles: string[] = [];

const PRODUCT_ANGLE_PRESETS = ['正面包装', '背面成分', '膏体特写', '使用效果', '自定义'] as const;
const MAX_PROMPT_HISTORY = 20;

const projectsById = new Map<string, ProjectRecord>();
const projectSaveQueues = new Map<string, Promise<void>>();
let projectFilter: 'all' | StudioStatus = 'all';
let visibleIds: string[] = [];
let projectSearch = '';
const selectedJobIds = new Set<string>();

let activeProject: ProjectRecord | null = null;
const compiledCache = new Map<string, CompiledResult | null>();
let step1Subtab: 'shots' | 'audio' | 'people' | 'swap' = 'shots';
let step3PromptViewMode: 'clean' | 'h3' = 'clean';
let step3HistoryOpen = false;
let activeSegIndex = 1;
let promptSaveDebounceTimer: number | null = null;
let manualComposeClips: string[] = [];

// 批量队列
interface BatchItem {
  id: string; path: string; title: string; jobId?: string;
  state: EntryState | 'draft'; error?: string;
}
interface ProjectGroup {
  id: string; title: string; createdAt: string; mode: string;
  opts: CreateOpts; items: BatchItem[];
}
const GROUP_STORAGE_KEY = 'tk_project_groups_v1';
let projectGroups: ProjectGroup[] = (() => {
  try {
    const data = JSON.parse(localStorage.getItem(GROUP_STORAGE_KEY) || '[]');
    return Array.isArray(data) ? data : [];
  } catch { return []; }
})();
let activeGroupId: string | null = null;
const manualPreparingItems = new Set<string>();
function persistGroups(): void { localStorage.setItem(GROUP_STORAGE_KEY, JSON.stringify(projectGroups)); }
function createGroup(videos: StagedVideo[], opts: CreateOpts, mode: string): ProjectGroup | null {
  if (videos.length < 2) return null;
  const id = crypto.randomUUID();
  const title = opts.swapName
    ? `换品 · ${opts.swapName}（${videos.length} 条）`
    : `${stripExt(videos[0].name)} 等 ${videos.length} 条`;
  const group: ProjectGroup = {
    id,
    title,
    createdAt: new Date().toISOString(),
    mode,
    opts: { ...opts, groupId: id },
    items: videos.map((v) => ({ id: crypto.randomUUID(), path: v.path, title: stripExt(v.name), state: 'queued' })),
  };
  projectGroups.unshift(group);
  persistGroups();
  return group;
}
function groupItem(groupId?: string, itemId?: string): BatchItem | undefined {
  return projectGroups.find(g => g.id === groupId)?.items.find(i => i.id === itemId);
}
function syncGroupItem(entry: RunEntry): void {
  const item = groupItem(entry.groupId, entry.itemId);
  if (!item) return;
  item.state = entry.state; item.jobId = entry.jobId; item.error = entry.error;
  persistGroups();
}
let batchEntries: RunEntry[] = [];
let isBatchRunning = false;
let pauseRequested = false;
let activeWorkers = 0;
let projectsRoot = '';
let serviceAddress = '';
const durations = new Map<string, number>();

// 手动操作 / 细粒度忙碌状态
const manualBusy = new Map<string, BusyInfo>(); // jobId -> 正在做什么
const analyzeBusy = new Map<string, BusyInfo>(); // jobId
const refBusy = new Map<string, BusyInfo>(); // `${jobId}|${idx}`
const segBusy = new Map<string, BusyInfo>(); // `${jobId}|${segIndex}`

const adjustDrafts = new Map<string, { instruction: string; lang: string }>();
let openSequence = 0;
let openingId = '';
let loggedInEmail = '';

async function revealFile(path: string): Promise<void> {
  try {
    await window.tkApi.openPath(path);
  } catch (err) {
    showToast(cleanErr(err), 'error');
  }
}

function projectStatus(proj: ProjectRecord, message: string, since = 0): void {
  if (activeProject?.jobId === proj.jobId) setWorkspaceStatus(message, since);
}

// ---------------- Utilities ----------------
function toFileUrl(p: string): string {
  if (!p) return '';
  return 'file://' + encodeURI(p).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function baseName(filePath: string): string {
  const parts = String(filePath || '').split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, '') || name;
}

function fmtMMSS(sec: number): string {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = (s - m * 60).toFixed(2).padStart(5, '0');
  return `${String(m).padStart(2, '0')}:${r}`;
}

function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} 秒`;
  return `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function cleanErr(err: unknown): string {
  let s = String((err as Error)?.message || err || '');
  s = s.replace(/Error invoking remote method '[^']+':\s*/g, '');
  s = s.replace(/^(\s*Error:\s*)+/g, '');
  return s.trim() || '未知错误';
}

function sinceHtml(label: string, since: number): string {
  return `<span data-since="${since}" data-label="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
}

// 所有 data-since 元素每秒刷新「已用时间」
window.setInterval(() => {
  const now = Date.now();
  document.querySelectorAll<HTMLElement>('[data-since]').forEach((el) => {
    const since = Number(el.dataset.since || 0);
    if (!since) return;
    const label = el.dataset.label || '';
    el.textContent = `${label}${label ? ' · ' : ''}已用 ${fmtElapsed(now - since)}`;
  });
}, 1000);

let toastTimer: number | null = null;
function showToast(msg: string, kind: 'info' | 'error' = 'info'): void {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('error', kind === 'error');
  el.classList.add('show');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('show'), kind === 'error' ? 5200 : 2600);
}

/** 按钮点击后立刻显示转圈 + 文字，结束后恢复；出错统一红色提示 */
async function runAction(
  btn: HTMLButtonElement | null,
  busyText: string,
  fn: () => Promise<void>,
  okMsg?: string,
): Promise<boolean> {
  if (btn?.classList.contains('is-busy')) return false;
  const orig = btn ? btn.innerHTML : '';
  if (btn) {
    btn.classList.add('is-busy');
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> ${escapeHtml(busyText)}`;
  }
  try {
    await fn();
    if (okMsg) showToast(okMsg);
    return true;
  } catch (err) {
    if (!(err instanceof PausedError)) showToast(cleanErr(err), 'error');
    return false;
  } finally {
    if (btn && btn.isConnected) {
      btn.classList.remove('is-busy');
      btn.disabled = false;
      btn.innerHTML = orig;
      syncWorkspaceLocks();
      if (btn.id === 'startStepByStepBtn') updateHomeButtons();
    }
  }
}

function markStepDone(proj: ProjectRecord, step: number): void {
  if (!proj.completedSteps.includes(step)) {
    proj.completedSteps = [...proj.completedSteps, step].sort((a, b) => a - b);
  }
}

/**
 * 每张图/每段视频用固定请求编号：中途关掉软件再点「继续制作」，云端会直接返回已生成的结果不重复扣分；
 * 只有生成成功或明确失败后才换新编号（重画/重拍走新编号）。
 */
function mediaRequestId(proj: ProjectRecord, key: string): string {
  const seq = (proj.reqSeq || {})[key] || 1;
  return `${proj.jobId}_${key}_${seq}`;
}

function bumpMediaRequest(proj: ProjectRecord, key: string): void {
  proj.reqSeq = { ...(proj.reqSeq || {}), [key]: ((proj.reqSeq || {})[key] || 1) + 1 };
}

function resolveActiveModel(cat: ModelCategory, project?: ProjectRecord): { provider: ProviderConfig; model: ProviderModel } | null {
  const key = cat === 'image' ? project?.imageModelKey || providersState.activeImageKey : project?.videoModelKey || providersState.activeVideoKey;
  const [pid, mid] = String(key || '').split('::');
  const provider = providersState.providers.find((p) => p.id === pid);
  const model = provider?.models.find((m) => m.id === mid);
  if (provider && model) return { provider, model };
  if (project && (cat === 'image' ? project.imageModelKey : project.videoModelKey)) return null;
  const fallback = providersState.providers.find((p) => p.category === cat && p.models.length > 0);
  return fallback ? { provider: fallback, model: fallback.models[0] } : null;
}

function getActiveDialect(project?: ProjectRecord): string {
  const v = resolveActiveModel('video', project);
  return v && v.model.dialect !== 'img' ? v.model.dialect : 'minimax_h3';
}

function modelLabel(p: ProviderConfig, m: ProviderModel): string {
  return p.isOfficial ? m.name : `${p.name} · ${m.name}`;
}

let creditsTimer: number | null = null;
function refreshCreditsSoon(): void {
  if (creditsTimer) return;
  creditsTimer = window.setTimeout(() => {
    creditsTimer = null;
    void refreshAccountUI();
  }, 1500);
}

// ---------------- Project Registry (单一内存源，避免后台任务与页面各存一份) ----------------
function isJobQueuedOrRunning(jobId: string): boolean {
  return batchEntries.some((e) => e.jobId === jobId && (e.state === 'running' || e.state === 'queued'));
}

function isJobBusy(jobId: string): boolean {
  return isJobQueuedOrRunning(jobId) || manualBusy.has(jobId);
}

function projectListSorted(): ProjectRecord[] {
  return [...projectsById.values()].sort((a, b) =>
    String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)),
  );
}

async function getProject(jobId: string): Promise<ProjectRecord | null> {
  const live = projectsById.get(jobId);
  if (live) return live;
  const rec = (await window.tkApi.projects.get(jobId)) as ProjectRecord | null;
  if (rec) projectsById.set(jobId, rec);
  return rec;
}

function aspectRatioZhLabel(aspect: string): string {
  const map: Record<string, string> = {
    '9:16': '9:16 竖屏',
    '16:9': '16:9 横屏',
    '1:1': '1:1 方形',
    '3:4': '3:4 竖屏',
    '4:3': '4:3 横屏',
  };
  return map[aspect] || `${aspect || '9:16'} 竖屏`;
}

function resolveTargetVideoAspect(proj: ProjectRecord): { aspectRatio: string; zhAspectLabel: string } {
  const ov = proj.videoAspectOverride;
  if (ov && ov !== 'follow') {
    return { aspectRatio: ov, zhAspectLabel: aspectRatioZhLabel(ov) };
  }
  const base = proj.aspectRatio || '9:16';
  return { aspectRatio: base, zhAspectLabel: proj.zhAspectLabel || aspectRatioZhLabel(base) };
}

function angleBestFor(label: string): string {
  if (label === '正面包装') return '手持/正面特写';
  if (label === '背面成分') return '成分展示/卖点说明';
  if (label === '膏体特写') return '质地演示/涂抹近景';
  if (label === '使用效果') return '使用效果/前后对比';
  return '按镜头场景自动匹配';
}

function buildProductAnglesPayload(images: string[], labels: string[]): ProductAngleItem[] {
  return images.map((_img, index) => {
    const label = (labels[index] || PRODUCT_ANGLE_PRESETS[index % 4] || '正面包装').trim() || '正面包装';
    return { index, label, best_for: angleBestFor(label) };
  });
}

function pushPromptHistory(
  proj: ProjectRecord,
  segIndex: number,
  source: 'compile' | 'manual' | 'ai',
  prompt: string,
  note?: string,
): void {
  const text = String(prompt || '').trim();
  if (!text) return;
  if (!proj.promptHistory) proj.promptHistory = {};
  const list = [...(proj.promptHistory[segIndex] || [])];
  if (list.length > 0 && list[0].prompt.trim() === text && list[0].source === source) {
    return;
  }
  list.unshift({
    ts: new Date().toISOString(),
    source,
    prompt: text,
    ...(note ? { note } : {}),
  });
  proj.promptHistory[segIndex] = list.slice(0, MAX_PROMPT_HISTORY);
}

async function saveProject(proj: ProjectRecord): Promise<void> {
  const prev = projectSaveQueues.get(proj.jobId) || Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      const saved = (await window.tkApi.projects.save(proj as unknown as Record<string, unknown>)) as ProjectRecord;
      proj.updatedAt = saved.updatedAt;
      proj.createdAt = saved.createdAt;
      projectsById.set(proj.jobId, proj);
      scheduleGridRender();
      if (activeProject?.jobId === proj.jobId) updateWorkspaceChrome();
    });
  projectSaveQueues.set(proj.jobId, next);
  await next;
}

async function loadProjectsAndRender(): Promise<void> {
  const list = ((await window.tkApi.projects.list()) as ProjectRecord[]) || [];
  const seen = new Set<string>();
  let groupChanged = false;
  for (const rec of list) {
    const item = groupItem(rec.groupId, rec.groupItemId);
    if (item && item.jobId !== rec.jobId) { item.jobId = rec.jobId; groupChanged = true; }
    seen.add(rec.jobId);
    const live = projectsById.get(rec.jobId);
    if (!live) projectsById.set(rec.jobId, rec);
    else if (!isJobBusy(rec.jobId)) Object.assign(live, rec);
  }
  for (const id of [...projectsById.keys()]) {
    if (!seen.has(id) && !isJobBusy(id)) projectsById.delete(id);
  }
  if (groupChanged) persistGroups();
  renderProjectsGrid();
}

function normalizedCompletedSteps(p: ProjectRecord): number[] {
  const set = new Set<number>();
  for (const s of p.completedSteps || []) {
    if (s >= 1 && s <= 3) set.add(s);
    else if (s === 4 || s === 5) {
      if (p.finalVideoPath || p.status === 'completed') set.add(4);
    }
  }
  if (p.finalVideoPath) set.add(4);
  if (missingSegments(p).length) { set.delete(3); set.delete(4); }
  return [...set].sort((a, b) => a - b);
}

function refreshStepIfShowing(proj: ProjectRecord, step: number): void {
  if (activeProject?.jobId !== proj.jobId) return;
  if (currentPage !== `step${step}`) return;
  if (step === 1) renderStep1();
  if (step === 2) renderStep2();
  if (step === 3) renderStep3();
  if (step === 4) renderStep4();
}

// ---------------- Navigation ----------------
function switchPage(pageId: string): void {
  openSequence++;
  openingId = '';
  if (pageId === 'step5') pageId = 'step4';
  const scrollToComposer = pageId === 'create';
  if (pageId === 'create') {
    activeGroupId = null;
    pageId = 'home';
  }
  if (pageId.startsWith('step') && !activeProject) {
    showToast('请先在首页导入视频或点开一个项目');
    pageId = 'home';
  }
  if (pageId === 'settings') {
    $('settingsDrawer').hidden = false;
    renderSettingsPage();
    document.querySelector<HTMLButtonElement>('[data-close=settingsDrawer]')?.focus();
    return;
  }
  if (pageId !== currentPage) {
    if (currentPage === 'step4') pauseBoth();
    document.querySelectorAll<HTMLVideoElement>('video').forEach((v) => v.pause());
    window.scrollTo(0, 0);
    if (pageId === 'queue' || pageId === 'home') {
      selectedJobIds.clear();
      projectFilter = 'all';
      projectSearch = ($('projectSearchInput') as HTMLInputElement).value = '';
    }
  }
  currentPage = pageId;
  $('projectsTab').classList.toggle('active', pageId !== 'queue');
  $('queueTab').classList.toggle('active', pageId === 'queue');
  document.querySelectorAll<HTMLElement>('.page').forEach((sec) => {
    sec.classList.toggle('is-active', sec.id === `page-${pageId === 'queue' ? 'home' : pageId}`);
  });
  const isWorkspace = pageId.startsWith('step');
  $('workspaceChrome').hidden = !isWorkspace;
  const hero = document.getElementById('homeHeroSection');
  if (hero) hero.hidden = Boolean(activeGroupId) || pageId === 'queue';

  if (isWorkspace && activeProject) {
    const stepNum = Math.max(1, Math.min(4, Number(pageId.replace('step', '')) || 1));
    activeProject.currentStep = stepNum;
    updateWorkspaceChrome();
    if (pageId === 'step1') renderStep1();
    if (pageId === 'step2') renderStep2();
    if (pageId === 'step3') renderStep3();
    if (pageId === 'step4') renderStep4();
  } else if (pageId === 'home' || pageId === 'queue') {
    if (pageId === 'home' && !activeGroupId) {
      syncModelSelectors();
      renderStagedVideos();
    }
    renderProjectsGrid();
    void loadProjectsAndRender();
    renderBatchPanel();
    if (scrollToComposer) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }
  updateRunningUi();
}

document.querySelectorAll<HTMLElement>('[data-nav]').forEach((el) => {
  el.addEventListener('click', () => {
    const target = el.dataset.nav;
    if (target === 'home' || target === 'queue') activeGroupId = null;
    if (target) switchPage(target);
  });
});

$('workspaceBackBtn').addEventListener('click', () => {
  activeGroupId = activeProject?.groupId || null;
  switchPage('home');
});
$('groupBackBtn').addEventListener('click', () => { activeGroupId = null; switchPage('home'); });

document.querySelectorAll<HTMLElement>('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const modalId = btn.dataset.close!;
    $(modalId).hidden = true;
    if (modalId === 'sourceVideoModal') ($('sourceModalVideo') as HTMLVideoElement).pause();
  });
});

document.querySelectorAll<HTMLElement>('.modal-backdrop').forEach((bg) => {
  bg.addEventListener('click', (e) => {
    if (e.target === bg) {
      bg.hidden = true;
      if (bg.id === 'sourceVideoModal') ($('sourceModalVideo') as HTMLVideoElement).pause();
    }
  });
});

// ---------------- Account & Credits ----------------
let accountRefreshSeq = 0;

async function refreshAccountUI(): Promise<void> {
  const seq = ++accountRefreshSeq;
  if (!$('creditsModal').hidden) {
    $('modalBalanceCredits').textContent = $('modalFrozenCredits').textContent = '…';
    $('recentLedgerBox').textContent = '正在查询积分…';
  }
  const info = (await window.tkApi.appInfo()) as {
    version: string;
    projectsRoot: string;
    session: { apiBase: string; email: string; loggedIn: boolean };
  };
  if (seq !== accountRefreshSeq) return;
  $('appVersionTag').textContent = `v${info.version}`;
  projectsRoot = info.projectsRoot || '';
  serviceAddress = info.session.apiBase;
  $('storagePath').textContent = projectsRoot;
  updateHomeButtons();
  const apiInput = $('apiBaseInput') as HTMLInputElement;
  if (document.activeElement !== apiInput) {
    apiInput.value = info.session.apiBase || 'https://tk-api.haocheng.de5.net';
  }

  const dot = $('cloudDot');
  try {
    await window.tkApi.cloud.healthz();
    if (seq !== accountRefreshSeq) return;
    dot.classList.remove('off');
  } catch {
    if (seq !== accountRefreshSeq) return;
    dot.classList.add('off');
  }

  if (!info.session.loggedIn) {
    loggedInEmail = '';
    $('balanceCredits').textContent = '0';
    $('modalBalanceCredits').textContent = '0';
    $('modalFrozenCredits').textContent = '0';
    $('openAuthBtn').textContent = '登录 / 注册';
    $('logoutBtn').hidden = true;
    $('recentLedgerBox').textContent = '登录后可查看积分记录';
    return;
  }

  try {
    const me = (await window.tkApi.cloud.me()) as {
      user: { email: string; balance_credits: number; frozen_credits: number };
      recent_ledger?: Array<{
        delta_credits?: number;
        delta?: number;
        note?: string;
        reason?: string;
        op_type?: string;
        created_at?: string;
      }>;
    };
    if (seq !== accountRefreshSeq) return;
    loggedInEmail = me.user.email;
    $('balanceCredits').textContent = String(me.user.balance_credits ?? 0);
    $('modalBalanceCredits').textContent = String(me.user.balance_credits ?? 0);
    $('modalFrozenCredits').textContent = String(me.user.frozen_credits ?? 0);
    $('openAuthBtn').textContent = '我的账号';
    $('accountEmail').textContent = me.user.email;
    $('logoutBtn').hidden = false;

    const ledger = me.recent_ledger || [];
    if (ledger.length) {
      $('recentLedgerBox').innerHTML =
        '<div style="font-weight:700;margin-bottom:6px">最近积分记录</div>' +
        ledger
          .slice(0, 8)
          .map((x) => {
            const delta = Number(x.delta_credits ?? x.delta ?? 0);
            const label = x.note || x.reason || x.op_type || '积分变动';
            return `<div class="row-between" style="padding:3px 0;border-bottom:1px solid var(--line)">
                <span class="muted">${escapeHtml(label)}</span>
                <span class="mono" style="color:${delta >= 0 ? '#6ee7b7' : '#fca5a5'}">${delta >= 0 ? '+' : ''}${delta}</span>
              </div>`;
          })
          .join('');
    } else {
      $('recentLedgerBox').textContent = '暂无积分记录';
    }
  } catch (err) {
    if (seq !== accountRefreshSeq) return;
    const expired = cleanErr(err).includes('登录已过期');
    loggedInEmail = expired ? '' : info.session.email;
    $('openAuthBtn').textContent = expired ? '登录已过期，重新登录' : '我的账号';
    $('accountEmail').textContent = loggedInEmail;
    $('balanceCredits').textContent = $('modalBalanceCredits').textContent = $('modalFrozenCredits').textContent = '—';
    $('recentLedgerBox').textContent = expired ? '登录已过期，请重新登录' : '积分查询失败，请检查网络后重新打开';
    dot.classList.add('off');
    $('logoutBtn').hidden = false;
  }
}

function requireLogin(): boolean {
  if (loggedInEmail) return true;
  showToast('请先登录账号', 'error');
  $('authModal').hidden = false;
  return false;
}

$('revealStorage').addEventListener('click', () => void revealFile(projectsRoot));
$('accountSettings').addEventListener('click', () => $('openAuthBtn').click());
$('changeService').addEventListener('click', () => {
  $('accountModal').hidden = true;
  ($('serviceOptions') as HTMLDetailsElement).open = true;
  $('authModal').hidden = false;
});
$('settingsDrawer').addEventListener('click', e => { if (e.target === $('settingsDrawer')) $('settingsDrawer').hidden = true; });
window.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  const top = [...document.querySelectorAll<HTMLElement>('.modal-backdrop:not([hidden]), .drawer-mask:not([hidden])')].pop();
  top?.querySelector<HTMLButtonElement>('[data-close]')?.click();
});
$('openAuthBtn').addEventListener('click', () => {
  if (loggedInEmail) { $('accountModal').hidden = false; return; }
  $('authMsg').textContent = '';
  $('authModal').hidden = false;
});

$('openCreditsModal').addEventListener('click', () => {
  $('redeemMsg').textContent = '';
  $('creditsModal').hidden = false;
  void refreshAccountUI();
});

$('logoutBtn').addEventListener('click', (e) => {
  void runAction(e.currentTarget as HTMLButtonElement, '退出中', async () => {
    await window.tkApi.cloud.logout();
    $('accountModal').hidden = true;
    await refreshAccountUI();
  }, '已退出登录');
});

$('sendRegCodeBtn').addEventListener('click', (e) => {
  const apiBase = ($('apiBaseInput') as HTMLInputElement).value.trim();
  const email = ($('authEmailInput') as HTMLInputElement).value.trim();
  if (!email) {
    $('authMsg').textContent = '请先输入邮箱';
    return;
  }
  void runAction(e.currentTarget as HTMLButtonElement, '发送中', async () => {
    $('authMsg').textContent = '';
    try {
      await window.tkApi.cloud.setApiBase(apiBase);
      const res = (await window.tkApi.cloud.sendCode(email, 'register')) as { dev_code?: string };
      $('authMsg').textContent = res.dev_code
        ? `验证码已生成：${res.dev_code}`
        : '验证码已发到你的邮箱，10 分钟内有效';
    } catch (err) {
      $('authMsg').textContent = `发送失败：${cleanErr(err)}`;
    }
  });
});

$('doLoginBtn').addEventListener('click', (e) => {
  const apiBase = ($('apiBaseInput') as HTMLInputElement).value.trim();
  const email = ($('authEmailInput') as HTMLInputElement).value.trim();
  const pw = ($('authPasswordInput') as HTMLInputElement).value;
  void runAction(e.currentTarget as HTMLButtonElement, '登录中', async () => {
    $('authMsg').textContent = '';
    try {
      await window.tkApi.cloud.setApiBase(apiBase);
      await window.tkApi.cloud.login(email, pw);
      $('authModal').hidden = true;
      await refreshAccountUI();
      showToast('登录成功');
    } catch (err) {
      $('authMsg').textContent = `登录失败：${cleanErr(err)}`;
    }
  });
});

$('doRegisterBtn').addEventListener('click', (e) => {
  const apiBase = ($('apiBaseInput') as HTMLInputElement).value.trim();
  const email = ($('authEmailInput') as HTMLInputElement).value.trim();
  const pw = ($('authPasswordInput') as HTMLInputElement).value;
  const code = ($('authCodeInput') as HTMLInputElement).value.trim();
  void runAction(e.currentTarget as HTMLButtonElement, '注册中', async () => {
    $('authMsg').textContent = '';
    try {
      await window.tkApi.cloud.setApiBase(apiBase);
      await window.tkApi.cloud.register(email, pw, code);
      $('authModal').hidden = true;
      await refreshAccountUI();
      showToast('注册并登录成功');
    } catch (err) {
      $('authMsg').textContent = `注册失败：${cleanErr(err)}`;
    }
  });
});

$('doRedeemBtn').addEventListener('click', (e) => {
  const code = ($('redeemCodeInput') as HTMLInputElement).value.trim();
  if (!code) {
    $('redeemMsg').textContent = '请先输入卡密';
    return;
  }
  void runAction(e.currentTarget as HTMLButtonElement, '充值中', async () => {
    try {
      const res = (await window.tkApi.cloud.redeem(code)) as { credits_added?: number; balance_credits?: number };
      ($('redeemCodeInput') as HTMLInputElement).value = '';
      $('redeemMsg').textContent = `充值成功 +${res.credits_added ?? 0} 积分，当前可用 ${res.balance_credits ?? 0} 积分`;
      await refreshAccountUI();
    } catch (err) {
      $('redeemMsg').textContent = `充值失败：${cleanErr(err)}`;
    }
  });
});

// ---------------- Model Dropdowns Sync ----------------
function populateModelDropdown(selectEl: HTMLSelectElement, cat: ModelCategory, prefix: string): void {
  const activeKey = cat === 'image' ? providersState.activeImageKey : providersState.activeVideoKey;
  const options: Array<{ key: string; label: string }> = [];
  for (const p of providersState.providers) {
    if (p.category !== cat) continue;
    for (const m of p.models) {
      options.push({ key: `${p.id}::${m.id}`, label: `${prefix}${modelLabel(p, m)}` });
    }
  }
  selectEl.innerHTML = options
    .map((o) => `<option value="${escapeHtml(o.key)}">${escapeHtml(o.label)}</option>`)
    .join('');
  if (options.some((o) => o.key === activeKey)) selectEl.value = activeKey;
  else if (options.length) selectEl.value = options[0].key;
}

function syncModelSelectors(): void {
  populateModelDropdown($('homeImgModelSelect') as HTMLSelectElement, 'image', '图片：');
  populateModelDropdown($('homeVidModelSelect') as HTMLSelectElement, 'video', '视频：');
  updateWorkspaceChrome();
}

async function setActiveModelKey(cat: ModelCategory, key: string): Promise<void> {
  const field = cat === 'image' ? 'activeImageKey' : 'activeVideoKey';
  providersState = await window.tkApi.providers.save({ ...providersState, [field]: key }) as ProvidersState;
  syncModelSelectors();
  updateHomeButtons();
  if (!$('settingsDrawer').hidden) renderSettingsPage();
}

function creationMode(): string {
  return document.querySelector<HTMLInputElement>('input[name=mode]:checked')?.value || 'review';
}

function restoreMode(): void {
  const saved = localStorage.getItem('tk_creation_mode') || 'review';
  document.querySelectorAll<HTMLInputElement>('input[name=mode]').forEach((r) => {
    r.checked = r.value === saved;
  });
}

$('page-create').addEventListener('change', () => {
  localStorage.setItem('tk_creation_mode', creationMode());
  updateHomeButtons();
});
$('newProjectBtn').addEventListener('click', () => {
  const wasOnTopHome = currentPage === 'home' && !activeGroupId;
  activeGroupId = null;
  switchPage('create');
  if (wasOnTopHome) $('pickVideosBtn').click();
});
$('openExampleBtn').addEventListener('click', () => switchPage('example'));
window.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  if (dropZone.contains(e.target as Node) || $('swapFields').contains(e.target as Node)) return;
  if (!['home', 'queue'].includes(currentPage) || stagedPreparing || !$('settingsDrawer').hidden) return;
  const files = Array.from(e.dataTransfer?.files || []) as Array<File & { path?: string }>;
  const paths = files.map((file) => window.tkApi.getPathForFile(file) || file.path || '').filter(Boolean);
  if (paths.length) {
    activeGroupId = null;
    switchPage('create');
    addStagedVideoPaths(paths);
  }
});
window.addEventListener('paste', (e) => {
  if (!['home'].includes(currentPage) || activeGroupId || stagedPreparing || !$('settingsDrawer').hidden) return;
  const files = Array.from(e.clipboardData?.files || []) as Array<File & { path?: string }>;
  if (!files.length) return;
  const paths = files.map((f) => window.tkApi.getPathForFile(f) || f.path || '').filter(Boolean);
  if (!paths.length) return;
  const videos = paths.filter((p) => /\.(mp4|mov|webm|mkv|m4v)$/i.test(p));
  const images = paths.filter((p) => /\.(png|jpe?g|webp|heic|heif|bmp)$/i.test(p));
  if (!videos.length && !images.length) return;
  e.preventDefault();
  if (videos.length) addStagedVideoPaths(videos);
  if (images.length) addProductImages(images);
});

// ---------------- Home: 导入视频预览（1 条大预览 / 多条缩略图 / 超过 18 条折叠） ----------------
const lazyVideoObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const v = entry.target as HTMLVideoElement;
      const src = v.dataset.lazySrc;
      if (src && !v.getAttribute('src')) v.src = src;
      lazyVideoObserver.unobserve(v);
    }
  },
  { rootMargin: '240px' },
);

function existingSourceSet(): Set<string> {
  return new Set(projectListSorted().map((p) => p.sourceVideoPath).filter(Boolean));
}

function stagedStatusHtml(path: string): string {
  const st = stagedStatus.get(path);
  if (!st) return '';
  const spinning = st.includes('中');
  return `<div class="thumb-status">${spinning ? '<span class="spinner"></span>' : ''}<span>${escapeHtml(st)}</span></div>`;
}

function updateHomeButtons(): void {
  const n = stagedVideos.length;
  const mode = creationMode();
  ($('pickVideosBtn') as HTMLButtonElement).disabled = stagedPreparing;
  const step = $('startStepByStepBtn') as HTMLButtonElement;
  const batch = $('startBatchOneClickBtn') as HTMLButtonElement;
  step.hidden = false;
  batch.hidden = mode === 'manual';

  for (const b of [step, batch]) if (!b.classList.contains('is-busy')) b.disabled = !n || stagedPreparing;
  if (!step.classList.contains('is-busy')) {
    const label = mode === 'manual' ? '仅准备素材' : '开始复刻';
    step.textContent = n > 1 ? `${label} · ${n} 条 →` : `${label} →`;
  }
  if (!batch.classList.contains('is-busy')) {
    const label = isBatchRunning ? '✦ 加入队列' : mode === 'review' ? '✦ 一键至参考图' : '✦ 一键复刻';
    batch.textContent = n > 1 ? `${label} · ${n} 条 →` : `${label} →`;
  }
  const costEl = $('costHint');
  const times = stagedVideos.map(v => durations.get(v.path) || 0);
  const analysis = n && times.every(Boolean) ? `预计分析 ${analysisCost(times)} 积分` : '分析前 30 秒 5 积分，超出每 15 秒加 3 积分';
  costEl.hidden = false;
  costEl.title = '每条视频单独计费，超出 30 秒的部分不足 15 秒按 15 秒计。第三方模型另计。';
  costEl.textContent = mode === 'manual'
    ? '仅本地准备，不扣积分'
    : `${analysis}，完整复用 0 积分，复用原片换品 5 积分 · 官方生图 2 积分/张 · 视频 15 积分/段`;
  $('newProjectBtn').textContent = n ? `已选 ${n} 条` : '＋ 新建项目';
}

function renderStagedVideos(): void {
  const grid = $('stagedVideosGrid');
  const n = stagedVideos.length;
  $('clearStagedBtn').hidden = n === 0 || stagedPreparing;
  updateHomeButtons();

  const summaryRow = $('stagedSummaryRow');
  const toggleBtn = $('stagedToggleBtn');
  if (!n) {
    grid.className = 'staged-grid';
    grid.innerHTML = '';
    summaryRow.hidden = true;
    return;
  }

  const existing = existingSourceSet();
  const dupCount = stagedVideos.filter((v) => existing.has(v.path)).length;
  summaryRow.hidden = n < 2;
  $('stagedSummaryText').textContent =
    `已选 ${n} 条视频` + (dupCount ? ` · 其中 ${dupCount} 条已导入过，将创建新项目` : '');
  toggleBtn.hidden = n <= STAGED_COLLAPSE_LIMIT;
  toggleBtn.textContent = stagedExpanded ? '收起' : `展开全部 ${n} 条`;

  // 单条：大预览
  if (n === 1) {
    const v = stagedVideos[0];
    grid.className = 'staged-single';
    grid.innerHTML = `
      <div style="position:relative">
        <video class="staged-single-video" src="${toFileUrl(v.path)}#t=0.3" muted controls playsinline preload="metadata"></video>
        ${stagedStatusHtml(v.path)}
      </div>
      <div class="staged-single-info">
        <div class="staged-name" title="${escapeHtml(v.path)}">${escapeHtml(v.name)}</div>
        <div class="muted" id="stagedSingleMeta">读取视频信息中…</div>
        ${existing.has(v.path) ? '<span class="tag warn">此视频已导入过，将创建新项目</span>' : ''}
        ${stagedPreparing ? '' : '<button class="btn sm" data-remove-staged="0">移除</button>'}
      </div>`;
    const vid = grid.querySelector('video') as HTMLVideoElement;
    vid.addEventListener('loadedmetadata', () => {
      const meta = document.getElementById('stagedSingleMeta');
      if (meta) {
        const orient = vid.videoHeight > vid.videoWidth ? '竖屏' : vid.videoHeight < vid.videoWidth ? '横屏' : '方形';
        meta.textContent = `${vid.videoWidth}×${vid.videoHeight} · ${orient} · ${vid.duration.toFixed(1)} 秒`;
      }
    });
  } else {
    // 多条：缩略图网格；超过上限时折叠
    grid.className = 'staged-grid';
    const collapsed = n > STAGED_COLLAPSE_LIMIT && !stagedExpanded;
    const showCount = collapsed ? STAGED_COLLAPSE_LIMIT - 1 : n;
    const tiles = stagedVideos
      .slice(0, showCount)
      .map(
        (v, idx) => `
        <div class="staged-thumb">
          <div class="staged-thumb-media">
            <video muted playsinline preload="metadata" data-lazy-src="${toFileUrl(v.path)}#t=0.3" data-dur-idx="${idx}"></video>
            <span class="thumb-dur" id="stagedDur${idx}" hidden></span>
            ${existing.has(v.path) ? '<span class="thumb-dup">做过</span>' : ''}
            ${stagedPreparing ? '' : `<button class="thumb-x" data-remove-staged="${idx}" title="移除">✕</button>`}
            ${stagedStatusHtml(v.path)}
          </div>
          <div class="staged-name" title="${escapeHtml(v.path)}">${escapeHtml(v.name)}</div>
        </div>`,
      )
      .join('');
    const more = collapsed
      ? `<button class="staged-more" id="stagedMoreTile">+${n - showCount}<br/>展开全部</button>`
      : '';
    grid.innerHTML = tiles + more;

    grid.querySelectorAll<HTMLVideoElement>('video[data-lazy-src]').forEach((vid) => {
      vid.addEventListener('loadedmetadata', () => {
        const badge = document.getElementById(`stagedDur${vid.dataset.durIdx}`);
        if (badge) {
          badge.textContent = `${vid.duration.toFixed(1)}s`;
          badge.hidden = false;
        }
      });
      lazyVideoObserver.observe(vid);
    });
    document.getElementById('stagedMoreTile')?.addEventListener('click', () => {
      stagedExpanded = true;
      renderStagedVideos();
    });
  }

  grid.querySelectorAll<HTMLButtonElement>('[data-remove-staged]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.removeStaged);
      stagedVideos.splice(idx, 1);
      renderStagedVideos();
    });
  });
}

$('stagedToggleBtn').addEventListener('click', () => {
  stagedExpanded = !stagedExpanded;
  renderStagedVideos();
});

function addStagedVideoPaths(paths: string[]): void {
  if (stagedPreparing) return;
  const existing = new Set(stagedVideos.map((v) => v.path));
  let added = 0;
  let skipped = 0;
  for (const p of paths) {
    if (!p) continue;
    if (!/\.(mp4|mov|webm|mkv)$/i.test(p)) {
      skipped += 1;
      continue;
    }
    if (existing.has(p)) continue;
    stagedVideos.push({ path: p, name: baseName(p) });
    existing.add(p);
    added += 1;
  }
  if (added) {
    stagedStatus.clear();
    for (const path of paths) {
      if (!stagedVideos.some(v => v.path === path)) continue;
      void window.tkApi.media.probe(path).then(({ durationSec }) => {
        if (durationSec > 0) durations.set(path, durationSec);
        updateHomeButtons();
      }).catch(() => undefined);
    }
  }
  renderStagedVideos();
  if (added) showToast(`已加入 ${added} 条视频`);
  if (skipped) showToast(`有 ${skipped} 个文件不是视频，已跳过`, 'error');
}

$('pickVideosBtn').addEventListener('click', async () => {
  const picked = (await window.tkApi.pickVideos()) as string[];
  addStagedVideoPaths(picked || []);
});

$('clearStagedBtn').addEventListener('click', () => {
  stagedVideos = [];
  stagedExpanded = false;
  stagedStatus.clear();
  renderStagedVideos();
});

const dropZone = $('homeDropZone');
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('is-dragover');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('is-dragover'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('is-dragover');
  const files = Array.from(e.dataTransfer?.files || []) as Array<File & { path?: string }>;
  const resolvedPaths = files
    .map((f) => window.tkApi.getPathForFile(f) || f.path || '')
    .filter(Boolean);
  addStagedVideoPaths(resolvedPaths);
});

function renderAngleThumbStrip(
  container: HTMLElement,
  images: string[],
  angles: string[],
  opts: {
    addBtnEl?: HTMLElement | null;
    clearBtnEl?: HTMLElement | null;
    onChange: () => void;
  },
): void {
  if (opts.clearBtnEl) opts.clearBtnEl.hidden = images.length === 0;
  container.querySelectorAll('.prod-thumb-wrap').forEach((n) => n.remove());
  images.forEach((p, idx) => {
    const curAngle = angles[idx] || PRODUCT_ANGLE_PRESETS[idx % 4] || '正面包装';
    const isPreset = (PRODUCT_ANGLE_PRESETS as readonly string[]).includes(curAngle) && curAngle !== '自定义';
    const selectVal = isPreset ? curAngle : '自定义';
    const wrap = document.createElement('div');
    wrap.className = 'prod-thumb-wrap';
    wrap.style.position = 'relative';
    wrap.innerHTML = `
      <img class="prod-thumb" src="${toFileUrl(p)}" title="${escapeHtml(baseName(p))}" />
      <button class="thumb-x" style="top:-6px;right:-6px" data-rm-prod="${idx}" title="移除">✕</button>
      <select class="prod-angle-select" data-angle-sel="${idx}" title="选择商品图拍摄角度">
        ${PRODUCT_ANGLE_PRESETS.map(
          (lbl) => `<option value="${escapeHtml(lbl)}" ${lbl === selectVal ? 'selected' : ''}>${escapeHtml(lbl)}</option>`,
        ).join('')}
      </select>
      <input type="text" class="prod-angle-custom" data-angle-custom="${idx}" placeholder="自定义角度" value="${isPreset ? '' : escapeHtml(curAngle)}" ${isPreset ? 'hidden' : ''} />
    `;
    wrap.querySelector<HTMLButtonElement>('[data-rm-prod]')!.addEventListener('click', () => {
      images.splice(idx, 1);
      angles.splice(idx, 1);
      opts.onChange();
    });
    const sel = wrap.querySelector<HTMLSelectElement>('[data-angle-sel]')!;
    const customInp = wrap.querySelector<HTMLInputElement>('[data-angle-custom]')!;
    sel.addEventListener('change', () => {
      if (sel.value === '自定义') {
        customInp.hidden = false;
        customInp.focus();
        angles[idx] = customInp.value.trim() || '自定义';
      } else {
        customInp.hidden = true;
        angles[idx] = sel.value;
      }
    });
    customInp.addEventListener('input', () => {
      angles[idx] = customInp.value.trim() || '自定义';
    });
    if (opts.addBtnEl) container.insertBefore(wrap, opts.addBtnEl);
    else container.appendChild(wrap);
  });
  if (opts.addBtnEl) opts.addBtnEl.hidden = images.length >= 4;
}

function renderStagedProducts(): void {
  renderAngleThumbStrip($('swapThumbsRow'), stagedProductImages, stagedProductAngles, {
    addBtnEl: $('prodChipAddBtn'),
    clearBtnEl: $('clearProdImgsBtn'),
    onChange: renderStagedProducts,
  });
  $('prodChipAddBtn2').hidden = stagedProductImages.length >= 3;
}

function addProductImages(picked: string[]): void {
  if (!picked?.length) return;
  let overflow = 0;
  for (const p of picked) {
    if (!/\.(png|jpe?g|webp|heic|heif|bmp)$/i.test(p)) { overflow += 1; continue; }
    if (stagedProductImages.includes(p)) continue;
    if (stagedProductImages.length < 4) {
      stagedProductAngles.push(PRODUCT_ANGLE_PRESETS[stagedProductImages.length % 4] || '正面包装');
      stagedProductImages.push(p);
    } else {
      overflow += 1;
    }
  }
  renderStagedProducts();
  if (overflow) showToast('仅支持图片，最多添加 4 张', 'error');
}
async function pickSwapProductImages(): Promise<void> {
  addProductImages((await window.tkApi.pickImages()) as string[] || []);
}
$('prodChipAddBtn').addEventListener('click', () => void pickSwapProductImages());
$('prodChipAddBtn2').addEventListener('click', () => void pickSwapProductImages());
const productDropZone = $('swapThumbsRow');
productDropZone.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); productDropZone.classList.add('is-dragover'); });
productDropZone.addEventListener('dragleave', (e) => { if (!productDropZone.contains(e.relatedTarget as Node)) productDropZone.classList.remove('is-dragover'); });
productDropZone.addEventListener('drop', (e) => {
  e.preventDefault(); e.stopPropagation(); productDropZone.classList.remove('is-dragover');
  addProductImages(Array.from(e.dataTransfer?.files || []).map(f => window.tkApi.getPathForFile(f)).filter(Boolean));
});
$('clearProdImgsBtn').addEventListener('click', () => {
  stagedProductImages = [];
  stagedProductAngles = [];
  renderStagedProducts();
});

function readCreateOpts(): CreateOpts {
  const imgs = [...stagedProductImages];
  return {
    pauseAfterRefs: creationMode() === 'review',
    serialRefs: ($('serialRefs') as HTMLInputElement).checked,
    imageModelKey: ($('homeImgModelSelect') as HTMLSelectElement).value,
    videoModelKey: ($('homeVidModelSelect') as HTMLSelectElement).value,
    tier: (($('tierSelect') as HTMLSelectElement).value as 'efficiency' | 'quality') || 'efficiency',
    targetLanguage: (($('homeTargetLangSelect') as HTMLSelectElement)?.value || '').trim(),
    videoAspectOverride:
      ((($('homeVideoAspectSelect') as HTMLSelectElement)?.value as VideoAspectOverride) || 'follow'),
    swapName: ($('swapNameInput') as HTMLInputElement).value.trim(),
    swapNote: ($('swapNoteInput') as HTMLTextAreaElement).value.trim(),
    productImages: imgs,
    productAngles: buildProductAnglesPayload(imgs, stagedProductAngles),
  };
}

async function prepareVideoToProject(videoPath: string, opts: CreateOpts, groupItemId?: string): Promise<ProjectRecord> {
  const res = (await window.tkApi.media.prepare(videoPath)) as {
    jobId: string;
    workDir: string;
    sourceVideoPath: string;
    sourceHash?: string;
    prep: {
      probe: {
        width: number;
        height: number;
        fps: number;
        durationSec: number;
        aspectRatio: string;
        zhAspectLabel: string;
      };
      proxyVideoPath: string;
      audioPath: string | null;
      firstFramePath: string;
      hookContactSheetPath: string;
      fullSheetPath?: string;
    };
    shots: { cuts: number[] };
  };
  const now = new Date().toISOString();
  const rec: ProjectRecord = {
    jobId: res.jobId,
    groupId: opts.groupId,
    groupItemId,
    title: stripExt(baseName(videoPath)),
    createdAt: now,
    updatedAt: now,
    workDir: res.workDir,
    sourceVideoPath: res.sourceVideoPath,
    sourceHash: res.sourceHash,
    proxyVideoPath: res.prep.proxyVideoPath,
    audioPath: res.prep.audioPath,
    firstFramePath: res.prep.firstFramePath,
    hookContactSheetPath: res.prep.hookContactSheetPath,
    fullSheetPath: res.prep.fullSheetPath,
    durationSec: res.prep.probe.durationSec,
    aspectRatio: res.prep.probe.aspectRatio,
    zhAspectLabel: res.prep.probe.zhAspectLabel,
    videoAspectOverride: opts.videoAspectOverride || 'follow',
    width: res.prep.probe.width,
    height: res.prep.probe.height,
    fps: res.prep.probe.fps,
    cuts: res.shots.cuts || [],
    tier: opts.tier,
    pauseAfterRefs: opts.pauseAfterRefs,
    serialRefs: opts.serialRefs,
    imageModelKey: opts.imageModelKey,
    videoModelKey: opts.videoModelKey,
    targetLanguage: opts.targetLanguage || '',
    swapProductName: opts.swapName,
    swapProductNote: opts.swapNote,
    productImages: [...opts.productImages],
    productAngles: [...opts.productAngles],
    cloudTaskId: '',
    cloudStatus: '',
    cloudOutput: null,
    refJobs: [],
    localRefFiles: {},
    refOssKeys: {},
    generatedSegVideos: {},
    segVideoVersions: {},
    l0QcBySeg: {},
    customPrompts: {},
    promptHistory: {},
    finalVideoPath: '',
    jianyingDraftDir: '',
    currentStep: 1,
    completedSteps: [],
    status: 'draft',
    lastError: '',
  };
  await saveProject(rec);
  return rec;
}

// 逐步制作：逐条准备（每条缩略图上显示进度），完成后只进第一个项目
$('startStepByStepBtn').addEventListener('click', (e) => {
  if (!stagedVideos.length || !requireLogin()) return;
  const btn = e.currentTarget as HTMLButtonElement;
  const prepareOnly = creationMode() === 'manual';
  const items = [...stagedVideos];
  const opts = readCreateOpts();
  const group = createGroup(items, opts, 'manual');
  if (group) opts.groupId = group.id;
  void runAction(btn, `准备视频 0/${items.length}`, async () => {
    stagedPreparing = true;
    stagedStatus.clear();
    items.forEach((v) => stagedStatus.set(v.path, '排队中'));
    renderStagedVideos();

    const created: ProjectRecord[] = [];
    const failures: string[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const v = items[i];
      btn.innerHTML = `<span class="spinner"></span> 准备视频 ${i + 1}/${items.length}`;
      stagedStatus.set(v.path, '准备中');
      if (group) { manualPreparingItems.add(group.items[i].id); group.items[i].state = 'running'; persistGroups(); }
      $('createProgressHint').textContent = `正在准备「${v.name}」：抽首帧、开头动作图、自动切镜…`;
      renderStagedVideos();
      try {
        const record = await prepareVideoToProject(v.path, opts, group?.items[i].id);
        created.push(record);
        if (group) { group.items[i].jobId = record.jobId; group.items[i].state = 'draft'; persistGroups(); }
        stagedStatus.set(v.path, '已建好');
      } catch (err) {
        stagedStatus.set(v.path, '失败');
        if (group) { group.items[i].state = 'failed'; group.items[i].error = cleanErr(err); persistGroups(); }
        failures.push(`${v.name}：${cleanErr(err)}`);
      }
      if (group) manualPreparingItems.delete(group.items[i].id);
      renderStagedVideos();
    }

    stagedPreparing = false;
    $('createProgressHint').textContent = failures.length ? `有 ${failures.length} 条准备失败：${failures.join('；')}` : '';
    const failedPaths = new Set(items.filter((v) => stagedStatus.get(v.path) === '失败').map((v) => v.path));
    stagedVideos = group ? [] : stagedVideos.filter((v) => failedPaths.has(v.path));
    stagedStatus.clear();
    renderStagedVideos();

    if (created.length) {
      if (created.length > 1) showToast(`已准备 ${created.length} 条视频，先打开第 1 条`);
      await openProject(created[0].jobId, 'step1');
      if (!prepareOnly) void startAnalyzeManually(created[0]);
    }
  });
});

// 批量制作：留在首页，多条合并为 1 个批次项目卡片显示在「我的复刻项目」顶部
$('startBatchOneClickBtn').addEventListener('click', () => {
  if (!stagedVideos.length || !requireLogin()) return;
  if (creationMode() === 'manual') return;
  const effectiveMode = creationMode() === 'auto' ? 'auto' : 'review';
  const opts = readCreateOpts();
  opts.pauseAfterRefs = effectiveMode === 'review';
  const group = createGroup(stagedVideos, opts, effectiveMode);
  if (group) opts.groupId = group.id;
  const entries: RunEntry[] = stagedVideos.map((v, index) => ({
    groupId: group?.id,
    itemId: group?.items[index].id,
    key: `staged:${v.path}:${Date.now().toString(36)}`,
    title: stripExt(v.name),
    stagedPath: v.path,
    opts,
    state: 'queued',
    stepText: '排队中',
    pct: 0,
    since: Date.now(),
    error: '',
  }));
  stagedVideos = [];
  stagedExpanded = false;
  stagedStatus.clear();
  renderStagedVideos();
  enqueueEntries(entries);
  activeGroupId = null;
  switchPage('home');
  showToast(
    group
      ? `已新建批量项目（${entries.length} 条），点击下方卡片查看每条进度`
      : `已开始一键复刻（${entries.length} 条）`,
  );
});

// ---------------- 批量队列（同时跑 2 条，单条出错不影响其他） ----------------
function enqueueEntries(entries: RunEntry[]): void {
  if (!isBatchRunning) {
    // 新一轮批量：清掉上一轮已结束的记录
    batchEntries = batchEntries.filter((e) => e.state === 'running' || e.state === 'queued');
    isBatchRunning = true;
    pauseRequested = false;
  }
  for (const e of entries) {
    if (e.jobId && isJobQueuedOrRunning(e.jobId)) continue;
    batchEntries.push(e);
  }
  updateRunningUi();
  renderBatchPanel();
  scheduleGridRender();
  pumpWorkers();
}

function pumpWorkers(): void {
  while (activeWorkers < BATCH_CONCURRENCY && !pauseRequested) {
    const next = batchEntries.find((e) => e.state === 'queued');
    if (!next) break;
    activeWorkers += 1;
    void runEntry(next).finally(() => {
      activeWorkers -= 1;
      if (!pauseRequested) pumpWorkers();
      checkBatchFinished();
    });
  }
  checkBatchFinished();
}

function checkBatchFinished(): void {
  if (!isBatchRunning || activeWorkers > 0) return;
  const hasQueued = batchEntries.some((e) => e.state === 'queued');
  if (hasQueued && !pauseRequested) return;

  if (pauseRequested) {
    // 还没开始准备的视频放回导入区；已建项目的标记为暂停
    const restore: StagedVideo[] = [];
    for (const e of batchEntries) {
      if (e.state !== 'queued') continue;
      if (!e.jobId && e.stagedPath && !e.groupId) restore.push({ path: e.stagedPath, name: baseName(e.stagedPath) });
      const p = e.jobId && projectsById.get(e.jobId);
      if (p) { p.status = 'paused'; p.awaitingReview = false; void saveProject(p); }
      e.state = 'paused';
      e.stepText = '已暂停';
      syncGroupItem(e);
    }
    batchEntries = batchEntries.filter((e) => !(e.state === 'paused' && !e.jobId && !e.groupId));
    if (restore.length) {
      const have = new Set(stagedVideos.map((v) => v.path));
      stagedVideos.push(...restore.filter((r) => !have.has(r.path)));
      renderStagedVideos();
    }
    showToast(restore.length ? `已暂停，还没开始的 ${restore.length} 条视频放回了导入区` : '已暂停，进度都已保存');
  } else {
    const done = batchEntries.filter((e) => e.state === 'done').length;
    const stopped = batchEntries.filter(e => e.state === 'paused').length;
    const failed = batchEntries.filter((e) => e.state === 'failed').length;
    showToast(
      `本批次已结束 · 完成 ${done} · 失败 ${failed} · 暂停或待确认 ${stopped}`,
      failed ? 'error' : 'info',
    );
  }
  isBatchRunning = false;
  pauseRequested = false;
  updateRunningUi();
  renderBatchPanel();
  scheduleGridRender();
  updateHomeButtons();
}

function requestPause(): void {
  if (!isBatchRunning) return;
  pauseRequested = true;
  updateRunningUi();
  renderBatchPanel();
  showToast('正在暂停：正在做的这一步做完就停，排队中的不再开始');
}

function setEntry(entry: RunEntry, patch: Partial<RunEntry>): void {
  Object.assign(entry, patch);
  syncGroupItem(entry);
  scheduleGridRender();
  renderBatchPanel();
  updateRunningUi();
  if (entry.jobId && activeProject?.jobId === entry.jobId && currentPage.startsWith('step')) {
    if (entry.state !== 'running') refreshStepIfShowing(activeProject, Number(currentPage.slice(-1)));
    setWorkspaceStatus(entry.error || entry.stepText, entry.state === 'running' ? entry.since : 0);
  }
}

function checkPause(entry: RunEntry): void {
  if (pauseRequested || entry.pause) throw new PausedError();
}

async function runEntry(entry: RunEntry): Promise<void> {
  setEntry(entry, { state: 'running', since: Date.now(), stepText: '准备中', pct: 1, error: '' });
  let proj: ProjectRecord | null = null;
  try {
    if (!entry.jobId && entry.stagedPath && entry.opts) {
      setEntry(entry, { stepText: '准备视频（抽帧、切镜）', since: Date.now(), pct: 2 });
      proj = await prepareVideoToProject(entry.stagedPath, entry.opts, entry.itemId);
      entry.jobId = proj.jobId;
      entry.title = proj.title;
      syncGroupItem(entry);
    } else if (entry.jobId) {
      proj = await getProject(entry.jobId);
    }
    if (!proj) throw new Error('找不到项目文件');
    proj.status = 'running';
    proj.awaitingReview = false;
    proj.lastError = '';
    await saveProject(proj);
    checkPause(entry);
    const pausedAfterRefs = await runFullPipelineForProject(proj, entry);
    if (pausedAfterRefs) {
      proj.status = 'paused';
      proj.currentStep = 2;
      proj.awaitingReview = true;
      await saveProject(proj);
      setEntry(entry, { state: 'paused', stepText: '参考图已就绪 · 等待确认', pct: 50 });
      return;
    }
    proj.status = 'completed';
    await saveProject(proj);
    setEntry(entry, { state: 'done', stepText: '已出片', pct: 100 });
  } catch (err) {
    if (err instanceof PausedError) {
      if (proj) {
        proj.status = 'paused';
        await saveProject(proj).catch(() => undefined);
      }
      setEntry(entry, { state: 'paused', stepText: '已暂停' });
      return;
    }
    const msg = cleanErr(err);
    if (proj) {
      proj.status = 'failed';
      proj.lastError = msg;
      await saveProject(proj).catch(() => undefined);
    }
    setEntry(entry, { state: 'failed', stepText: '出错了', error: msg });
  }
}

async function runFullPipelineForProject(proj: ProjectRecord, entry: RunEntry): Promise<boolean> {
  const tick = (stepText: string, pct: number): void => setEntry(entry, { stepText, pct, since: Date.now() });

  // 第 1 步：原片分析
  if (!proj.cloudOutput) {
    tick('第1步 原片分析', 5);
    await runCloudAnalyzeForProject(proj, (p) =>
      setEntry(entry, { stepText: `第1步 原片分析 ${p}%`, pct: 5 + Math.round(p * 0.25) }),
    );
  }
  checkPause(entry);

  const plan = await getCompiledForProject(proj, true);
  if (!plan?.segments.length) throw new Error('分镜整理失败，没有可以生成的段落');
  for (const seg of plan.segments) assertSafeSegment(seg, getSegPromptText(proj, seg, getActiveDialect(proj)));
  // 第 2 步：参考图
  await runReferenceBatch(
    proj.refJobs, proj.localRefFiles,
    (job, canSubmit) => generateRefForProject(proj, job, canSubmit),
    (done, total) => tick(`第2步 参考图已完成 ${done}/${total}`, 30 + Math.round(done / total * 20)),
    () => pauseRequested || Boolean(entry.pause),
    proj.serialRefs ? 1 : 2,
  );
  checkPause(entry);

  // 批量「生完参考图先暂停确认」闸门：所有参考图已就绪、尚未确认且还没开始生视频时自动暂停，避免盲目扣视频积分
  if (
    proj.pauseAfterRefs &&
    !proj.refsApprovedForVideo &&
    Object.keys(proj.generatedSegVideos || {}).length === 0
  ) {
    return true;
  }

  // 第 3 步：分段视频，官方媒体任务总并发受进程级信号量控制。
  const compiled = await getCompiledForProject(proj, true);
  if (!compiled?.segments.length) throw new Error('分镜整理失败，没有可以生成的段落');
  const fmt = getActiveDialect(proj);
  const missingSegs = compiled.segments.filter((s) => !proj.generatedSegVideos[s.index]);
  if (missingSegs.length > 0) {
    const activeVid = resolveActiveModel('video', proj);
    const concurrency = resolveVideoConcurrency(Boolean(activeVid?.provider.isOfficial ?? true));
    let doneCount = 0;
    tick(`第3步 并行生成视频 0/${missingSegs.length}（${concurrency}路并发）`, 50);
    const poolRes = await runWithConcurrency(
      missingSegs,
      concurrency,
      async (seg) => {
        checkPause(entry);
        await generateSegmentVideoForProject(proj, seg, getSegPromptText(proj, seg, fmt));
        doneCount += 1;
        tick(
          `第3步 并行生成视频 ${doneCount}/${missingSegs.length}`,
          50 + Math.round((doneCount / missingSegs.length) * 40),
        );
      },
      { shouldStop: () => pauseRequested || Boolean(entry.pause) },
    );
    if (pauseRequested || entry.pause || poolRes.stoppedEarly) throw new PausedError();
    if (poolRes.errors.length > 0) {
      throw poolRes.errors[0].error;
    }
  }
  checkPause(entry);

  // 第 4 步：合成成片
  tick('第4步 合成成片', 94);
  await composeFinalForProject(proj);
  return false;
}

function updateRunningUi(): void {
  const running = batchEntries.filter((e) => e.state === 'running').length;
  const queued = batchEntries.filter((e) => e.state === 'queued').length;
  const manualCount = manualBusy.size;
  const anyActive = isBatchRunning || manualCount > 0;

  $('headerRunningPill').hidden = !anyActive;
  let text = '';
  if (pauseRequested) text = '正在暂停…';
  else if (isBatchRunning) text = `制作中 ${running} 条${queued ? ` · 排队 ${queued} 条` : ''}`;
  else if (manualCount) text = `处理中 ${manualCount} 项`;
  $('headerRunningText').textContent = text;
  // 项目内工具栏
  const projRunning = Boolean(activeProject && isJobQueuedOrRunning(activeProject.jobId));
  const oneClick = $('btnToolbarOneClick') as HTMLButtonElement;
  const toolbarPause = $('btnToolbarPause') as HTMLButtonElement;
  const entry = batchEntries.find(e => e.jobId === activeProject?.jobId && ['running','queued'].includes(e.state));
  const finished = activeProject && studioStatus(activeProject) === 'completed';
  oneClick.hidden = projRunning || Boolean(finished && currentPage === 'step4');
  oneClick.textContent = finished ? '查看成片' : activeProject && studioStatus(activeProject) === 'review' ? '确认并继续制作' : activeProject?.status === 'failed' ? '重试未完成步骤' : '继续制作';
  oneClick.disabled = Boolean(activeProject && manualBusy.has(activeProject.jobId));
  toolbarPause.hidden = !projRunning;
  toolbarPause.disabled = pauseRequested || Boolean(entry?.pause);
  toolbarPause.textContent = toolbarPause.disabled ? '正在暂停…' : '暂停此项目';
  syncWorkspaceLocks();
}

/** 项目正在自动跑时，锁住项目内的生成按钮，避免和后台任务冲突 */
function syncWorkspaceLocks(): void {
  if (!activeProject) return;
  const locked = isJobBusy(activeProject.jobId);
  const ids = [
    'projectImageModel', 'step3ExecModelSelect', 'step3VideoAspectSelect', 'modelFormatSelect',
    'runCloudAnalyzeBtn',
    'genAllRefsBtn',
    'genAllVideosBtn', 'genCurrentSegBtn', 'qcReshootSegBtn', 'recheckL0QcBtn', 'pickManualClipsBtn',
    'reswapBtn',
    'composeFinalBtn',
    'exportJianyingBtn',
    'exportJianyingPickDirBtn',
  ];
  for (const id of ids) {
    const b = document.getElementById(id) as HTMLButtonElement | null;
    if (!b || b.classList.contains('is-busy')) continue;
    b.disabled = locked;
    b.title = locked ? '项目制作中，暂停后可手动操作' : '';
  }
}

function renderBatchPanel(): void {
  const panel = $('homeBatchPanel');
  if (!batchEntries.length || currentPage !== 'queue') {
    panel.hidden = true;
    return;
  }
  const total = batchEntries.length;
  const done = batchEntries.filter((e) => e.state === 'done').length;
  const failed = batchEntries.filter((e) => e.state === 'failed').length;
  const running = batchEntries.filter((e) => e.state === 'running').length;
  const queued = batchEntries.filter((e) => e.state === 'queued').length;
  const paused = batchEntries.filter((e) => e.state === 'paused').length;
  const pct = Math.round(
    batchEntries.reduce((s, e) => s + (e.state === 'done' || e.state === 'failed' ? 100 : e.pct), 0) / total,
  );
  const pausedForRefsIds = batchEntries
    .filter((e) => e.state === 'paused' && e.jobId && projectsById.get(e.jobId)?.awaitingReview && !isJobBusy(e.jobId))
    .map((e) => e.jobId!);
  panel.hidden = false;
  panel.innerHTML = `
    <div class="row-between">
      <strong>${isBatchRunning ? (pauseRequested ? '正在暂停…' : '批量制作中') : pausedForRefsIds.length ? '有参考图等待确认' : '这一轮批量已结束'}</strong>
      <div class="row">
        <span class="muted">完成 ${done} · 失败 ${failed} · 进行中 ${running} · 排队 ${queued}${paused ? ` · 待确认/暂停 ${paused}` : ''} / 共 ${total}</span>
        ${
          pausedForRefsIds.length && !isBatchRunning
            ? `<button class="btn sm ai" id="batchContinueVideosBtn">▶ 确认并生成视频（${pausedForRefsIds.length} 条）</button>`
            : ''
        }
        ${
          isBatchRunning
            ? `<button class="btn sm danger" id="batchPanelPauseBtn" ${pauseRequested ? 'disabled' : ''}>暂停本批次</button>`
            : '<button class="btn sm" id="batchPanelCloseBtn">关闭</button>'
        }
      </div>
    </div>
    <div class="proj-prog mt-8"><div class="${isBatchRunning ? 'is-running' : ''}" style="width:${pct}%;background:${failed && !isBatchRunning ? 'var(--amber)' : 'var(--violet-solid)'}"></div></div>
  `;
  document.getElementById('batchPanelPauseBtn')?.addEventListener('click', requestPause);
  document.getElementById('batchContinueVideosBtn')?.addEventListener('click', async () => {
    if (!requireLogin()) return;
    for (const id of pausedForRefsIds) {
      const p = projectsById.get(id);
      if (p) {
        p.refsApprovedForVideo = true;
        await saveProject(p);
      }
    }
    enqueueJobIds(pausedForRefsIds);
  });
  document.getElementById('batchPanelCloseBtn')?.addEventListener('click', () => {
    batchEntries = [];
    renderBatchPanel();
  });
}

// ---------------- 手动操作也在卡片和顶栏上显示进度 ----------------
async function trackManual<T>(proj: ProjectRecord, text: string, fn: () => Promise<T>): Promise<T> {
  manualBusy.set(proj.jobId, { text, since: Date.now() });
  if (activeProject?.jobId === proj.jobId) {
    document.querySelectorAll<HTMLButtonElement>('[data-pick-ver], [data-toggle-ref], #aiAdjustInstruction, #aiAdjustLangSelect, #aiAdjustPromptBtn').forEach(b => b.disabled = true);
  }
  updateRunningUi();
  scheduleGridRender();
  try {
    return await fn();
  } finally {
    manualBusy.delete(proj.jobId);
    if (['step2', 'step3'].includes(currentPage)) refreshStepIfShowing(proj, Number(currentPage.slice(-1)));
    updateRunningUi();
    scheduleGridRender();
  }
}

function guardManual(proj: ProjectRecord | null): proj is ProjectRecord {
  if (!proj) return false;
  if (isJobBusy(proj.jobId)) {
    showToast('项目制作中，暂停后可手动操作', 'error');
    return false;
  }
  return true;
}

// ---------------- Home: 项目列表 ----------------
let gridRenderTimer: number | null = null;
function scheduleGridRender(): void {
  if (currentPage !== 'home' && currentPage !== 'queue') return;
  if (gridRenderTimer) return;
  gridRenderTimer = window.setTimeout(() => {
    gridRenderTimer = null;
    renderProjectsGrid();
  }, 300);
}

function runtimeForJob(jobId: string): { kind: 'running' | 'queued'; text: string; since: number; pct: number } | null {
  const e = batchEntries.find((x) => x.jobId === jobId && (x.state === 'running' || x.state === 'queued'));
  if (e) {
    return e.state === 'running'
      ? { kind: 'running', text: e.stepText, since: e.since, pct: e.pct }
      : { kind: 'queued', text: '排队中', since: 0, pct: e.pct };
  }
  const m = manualBusy.get(jobId);
  if (m) return { kind: 'running', text: m.text, since: m.since, pct: -1 };
  return null;
}

function removeGroupJob(jobId: string): void {
  for (const group of projectGroups) group.items = group.items.filter(item => item.jobId !== jobId);
  projectGroups = projectGroups.filter(group => group.items.length > 0);
  if (activeGroupId && !projectGroups.some(g => g.id === activeGroupId)) activeGroupId = null;
  persistGroups();
}
function itemStatus(item: BatchItem, all: ProjectRecord[]): StudioStatus {
  if (manualPreparingItems.has(item.id)) return 'running';
  const live = batchEntries.find(e => e.groupId && e.itemId === item.id && (e.state === 'queued' || e.state === 'running'));
  if (live) return live.state as 'queued' | 'running';
  const rec = all.find(p => p.jobId === item.jobId || p.groupItemId === item.id);
  if (rec) return studioStatus(rec, runtimeForJob(rec.jobId)?.kind);
  if (item.state === 'done') return 'completed';
  if (item.state === 'failed') return 'failed';
  return item.state === 'draft' ? 'draft' : 'paused';
}
function fmtShortDate(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16).replace('T', ' ');
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function matchesProjectFilter(state: StudioStatus): boolean {
  if (projectFilter === 'all') return true;
  if (projectFilter === 'running') return state === 'running' || state === 'queued' || state === 'paused';
  return state === projectFilter;
}

function projectTagLabel(p: ProjectRecord): { label: string; isSwap: boolean } {
  if (p.swapProductName) return { label: `换品 · ${p.swapProductName}`, isSwap: true };
  const fa = (p.cloudOutput?.final_analysis || {}) as Record<string, unknown>;
  const prodObj = (fa.product || {}) as Record<string, unknown>;
  const detected = String(fa.product_name || prodObj.name || fa.product_category || '').trim();
  if (detected) return { label: detected, isSwap: false };
  const dur = p.durationSec ? `${p.durationSec.toFixed(0)}s` : '';
  return { label: [resolveTargetVideoAspect(p).aspectRatio, dur].filter(Boolean).join(' · ') || '原片复刻', isSwap: false };
}

function groupProgress(group: ProjectGroup, all: ProjectRecord[]): string {
  const states = group.items.map((i) => itemStatus(i, all));
  const count = (s: StudioStatus) => states.filter((x) => x === s).length;
  const done = count('completed');
  const review = count('review');
  const running = count('running') + count('queued');
  const failed = count('failed');
  const other = states.length - done - review - running - failed;
  const pct = states.length ? Math.round((done * 100) / states.length) : 0;
  const retryable = group.items.filter(
    (i) => !i.jobId && !manualPreparingItems.has(i.id) && !batchEntries.some((e) => e.itemId === i.id && ['queued', 'running'].includes(e.state)),
  );
  const groupRecs = all.filter((p) => p.groupId === group.id || group.items.some((i) => i.jobId === p.jobId));
  const reviewRecIds = groupRecs.filter((p) => studioStatus(p, runtimeForJob(p.jobId)?.kind) === 'review' && !isJobBusy(p.jobId)).map((p) => p.jobId);
  const resumableRecIds = groupRecs
    .filter((p) => ['paused', 'failed', 'draft'].includes(studioStatus(p, runtimeForJob(p.jobId)?.kind)) && !isJobBusy(p.jobId))
    .map((p) => p.jobId);
  const barColor = done === states.length && states.length > 0 ? 'var(--green)' : failed && !running ? 'var(--amber)' : 'var(--violet-solid)';
  return `
    <div class="group-progress">
      <div class="row-between">
        <div class="row">
          <strong>批次进度</strong>
          <span class="group-progress-num">${done} / ${states.length} 已完成（${pct}%）</span>
          ${group.opts.swapName ? `<span class="card-tag is-swap">换品 · ${escapeHtml(group.opts.swapName)}</span>` : ''}
        </div>
        <div class="row">
          ${reviewRecIds.length ? `<button class="btn sm ai" id="approveGroupReviewBtn">✦ 确认参考图并继续 (${reviewRecIds.length})</button>` : ''}
          ${retryable.length ? `<button class="btn sm ai" id="retryGroupPending">继续未开始 (${retryable.length})</button>` : ''}
          ${resumableRecIds.length ? `<button class="btn sm" id="resumeGroupPausedBtn">▶ 继续/重试 (${resumableRecIds.length})</button>` : ''}
          ${isBatchRunning ? `<button class="btn sm danger" id="pauseGroupBtn" ${pauseRequested ? 'disabled' : ''}>${pauseRequested ? '正在暂停…' : 'Ⅱ 暂停批次'}</button>` : ''}
        </div>
      </div>
      <div class="proj-prog"><div class="${running ? 'is-running' : ''}" style="width:${pct}%;background:${barColor}"></div></div>
      <div class="group-progress-stats">
        <span>已完成 <b>${done}</b></span>
        ${running ? `<span class="stat-running">制作中 <b>${running}</b></span>` : ''}
        ${review ? `<span class="stat-review">待确认 <b>${review}</b></span>` : ''}
        ${failed ? `<span class="stat-failed">失败 <b>${failed}</b></span>` : ''}
        ${other ? `<span>待处理 <b>${other}</b></span>` : ''}
      </div>
    </div>`;
}

function renderGroupPosterCard(g: ProjectGroup, all: ProjectRecord[]): string {
  const id = escapeHtml(g.id);
  const states = g.items.map((i) => itemStatus(i, all));
  const total = g.items.length;
  const done = states.filter((x) => x === 'completed').length;
  const review = states.filter((x) => x === 'review').length;
  const running = states.filter((x) => x === 'running' || x === 'queued').length;
  const failed = states.filter((x) => x === 'failed').length;
  const first = all.find((p) => (p.groupId === g.id || g.items.some((i) => i.jobId === p.jobId)) && p.firstFramePath);
  const swapThumb = g.opts.productImages?.[0] || '';
  const pct = total ? Math.round((done * 100) / total) : 0;
  let pillCls = 'is-muted';
  let pillHtml = `进度 · ${pct}%`;
  let barColor = 'var(--violet-solid)';
  if (done === total && total > 0) {
    pillCls = 'is-ok';
    pillHtml = '✓ 全部完成';
    barColor = 'var(--green)';
  } else if (running > 0) {
    pillCls = 'is-running';
    pillHtml = `<span class="spinner"></span> 制作中 · ${done}/${total}`;
    barColor = 'var(--violet-solid)';
  } else if (review > 0) {
    pillCls = 'is-amber';
    pillHtml = `待确认参考图 · ${review}`;
    barColor = 'var(--amber)';
  } else if (failed > 0) {
    pillCls = 'is-err';
    pillHtml = `有失败 · ${failed} 条`;
    barColor = 'var(--amber)';
  }
  const summaryParts = [
    `${done}/${total} 完成`,
    running ? `${running} 制作中` : '',
    review ? `${review} 待确认` : '',
    failed ? `${failed} 失败` : '',
  ].filter(Boolean);
  const tagText = g.opts.swapName ? `换品 · ${g.opts.swapName}` : `批量 · ${total} 条`;
  const coverStyle = first ? `background-image:url('${escapeHtml(toFileUrl(first.firstFramePath))}')` : '';
  return `
    <article class="proj-card group-card ${running ? 'is-running' : ''}" data-group="${id}">
      <div class="proj-cover ${first ? '' : 'proj-placeholder-cover'}" style="${coverStyle}">
        <div class="proj-cover-top">
          <span class="card-status-pill ${pillCls}">${pillHtml}</span>
          <span class="card-group-badge">批量 · ${total} 条</span>
        </div>
        ${!first ? '<span class="ph-icon">🎬</span>' : ''}
        ${swapThumb ? `<img class="card-prod-mini" loading="lazy" src="${escapeHtml(toFileUrl(swapThumb))}" alt="替换商品" />` : ''}
      </div>
      <div class="proj-body">
        <div class="proj-head-row">
          <div class="proj-title" title="${escapeHtml(g.title)}">${escapeHtml(g.title)}</div>
          <button type="button" class="card-del-btn" data-delete-group="${id}" ${running ? 'disabled' : ''}>删除</button>
        </div>
        <div class="proj-meta-row">
          <span class="card-tag ${g.opts.swapName ? 'is-swap' : ''}">${g.opts.swapName ? '🔄 ' : '📦 '}${escapeHtml(tagText)}</span>
          <span class="proj-step-count">${done}/${total} 条</span>
        </div>
        <div class="proj-date">创建于 ${escapeHtml(fmtShortDate(g.createdAt))}</div>
        <div class="proj-prog"><div class="${running ? 'is-running' : ''}" style="width:${Math.max(running ? 8 : 0, pct)}%;background:${barColor}"></div></div>
        <div class="proj-foot">${escapeHtml(summaryParts.join(' · '))}</div>
      </div>
    </article>`;
}

function renderSinglePosterCard(p: ProjectRecord): string {
  const id = escapeHtml(p.jobId);
  const rt = runtimeForJob(p.jobId);
  const state = studioStatus(p, rt?.kind);
  const selected = selectedJobIds.has(p.jobId);
  const done = normalizedCompletedSteps(p).length;
  const pct = state === 'completed' ? 100 : rt && rt.pct >= 0 ? Math.max(8, rt.pct) : Math.round((done / 4) * 100);
  const swapThumb = p.productImages?.[0] || '';
  const tag = projectTagLabel(p);

  let pillCls = 'is-muted';
  let pillHtml = `${done}/4 阶段`;
  let barColor = 'var(--violet-solid)';
  if (state === 'completed') {
    pillCls = 'is-ok';
    pillHtml = '✓ 全部完成';
    barColor = 'var(--green)';
  } else if (state === 'running') {
    pillCls = 'is-running';
    pillHtml = `<span class="spinner"></span> ${rt && rt.pct >= 0 ? `制作中 · ${rt.pct}%` : '制作中'}`;
    barColor = 'var(--violet-solid)';
  } else if (state === 'queued') {
    pillCls = 'is-running';
    pillHtml = '排队中';
    barColor = 'var(--violet-solid)';
  } else if (state === 'review') {
    pillCls = 'is-amber';
    pillHtml = '待确认参考图';
    barColor = 'var(--amber)';
  } else if (state === 'paused') {
    pillCls = 'is-amber';
    pillHtml = `已暂停 · ${done}/4`;
    barColor = 'var(--amber)';
  } else if (state === 'failed') {
    pillCls = 'is-err';
    pillHtml = '生成失败';
    barColor = 'var(--red)';
  } else {
    pillCls = 'is-muted';
    pillHtml = done > 0 ? `进行中 · ${done}/4` : '待开始';
    barColor = 'var(--violet-solid)';
  }

  const coverStyle = p.firstFramePath ? `background-image:url('${escapeHtml(toFileUrl(p.firstFramePath))}')` : '';
  const footHtml =
    rt?.kind === 'running'
      ? sinceHtml(rt.text, rt.since)
      : state === 'failed'
        ? `<span class="proj-foot-err" title="${escapeHtml(p.lastError || '')}">${escapeHtml(p.lastError || '点击查看失败原因')}</span>`
        : state === 'review'
          ? `${p.refJobs.length} 张参考图待确认`
          : `${done}/4 阶段完成`;

  return `
    <article class="proj-card ${selected ? 'is-selected' : ''} ${state === 'running' ? 'is-running' : ''}" data-open-proj="${id}">
      <div class="proj-cover ${p.firstFramePath ? '' : 'proj-placeholder-cover'}" style="${coverStyle}">
        <div class="proj-cover-top">
          <span class="card-status-pill ${pillCls}">${pillHtml}</span>
          <button type="button" class="proj-check" data-check-proj="${id}" aria-label="选择 ${escapeHtml(p.title)}" title="多选">${selected ? '✓' : ''}</button>
        </div>
        ${!p.firstFramePath ? '<span class="ph-icon">🎞️</span>' : ''}
        ${swapThumb ? `<img class="card-prod-mini" loading="lazy" src="${escapeHtml(toFileUrl(swapThumb))}" alt="替换商品" />` : ''}
      </div>
      <div class="proj-body">
        <div class="proj-head-row">
          <div class="proj-title" title="${escapeHtml(p.title)}">${escapeHtml(p.title)}</div>
          <button type="button" class="card-del-btn" data-del-proj="${id}" ${rt ? 'disabled' : ''}>删除</button>
        </div>
        <div class="proj-meta-row">
          <span class="card-tag ${tag.isSwap ? 'is-swap' : ''}" title="${escapeHtml(tag.label)}">${tag.isSwap ? '🔄 ' : ''}${escapeHtml(tag.label)}</span>
          <span class="proj-step-count">${done}/4 阶段</span>
        </div>
        <div class="proj-date">创建于 ${escapeHtml(fmtShortDate(p.createdAt))}</div>
        <div class="proj-prog"><div class="${state === 'running' ? 'is-running' : ''}" style="width:${pct}%;background:${barColor}"></div></div>
        <div class="proj-foot">${footHtml}</div>
      </div>
    </article>`;
}

function renderPendingPosterCard(e: RunEntry): string {
  return `
    <article class="proj-card is-running">
      <div class="proj-cover proj-placeholder-cover">
        <div class="proj-cover-top">
          <span class="card-status-pill ${e.state === 'failed' ? 'is-failed' : 'is-running'}">${e.state === 'failed' ? '准备失败' : '<span class="spinner"></span> 准备中'}</span>
        </div>
        <span class="ph-icon">🎬</span>
      </div>
      <div class="proj-body">
        <div class="proj-head-row">
          <div class="proj-title" title="${escapeHtml(e.title)}">${escapeHtml(e.title)}</div>
        </div>
        <div class="proj-date">${escapeHtml(e.error || e.stepText)}</div>
        <div class="proj-prog" ${e.state === 'failed' ? 'hidden' : ''}><div class="is-running" style="width:${Math.max(10, e.pct)}%;background:var(--violet-solid)"></div></div>
        <div class="proj-foot">${e.state === 'failed' ? '请重新选择有效视频' : '排队准备中…'}</div>
      </div>
    </article>`;
}

async function retryGroupItem(group: ProjectGroup, itemId: string): Promise<void> {
  if (!requireLogin()) return;
  const item = group.items.find((i) => i.id === itemId);
  if (!item || item.jobId || manualPreparingItems.has(item.id) || batchEntries.some((e) => e.itemId === item.id && ['running', 'queued'].includes(e.state))) return;
  item.error = '';
  item.state = 'queued';
  persistGroups();
  if (group.mode === 'manual') {
    item.state = 'running';
    manualPreparingItems.add(item.id);
    persistGroups();
    renderProjectsGrid();
    try {
      const rec = await prepareVideoToProject(item.path, group.opts, item.id);
      item.jobId = rec.jobId;
      item.state = 'draft';
    } catch (err) {
      item.state = 'failed';
      item.error = cleanErr(err);
    }
    manualPreparingItems.delete(item.id);
    persistGroups();
    renderProjectsGrid();
  } else {
    enqueueEntries([
      {
        key: `group:${item.id}:${Date.now()}`,
        groupId: group.id,
        itemId: item.id,
        title: item.title,
        stagedPath: item.path,
        opts: group.opts,
        state: 'queued',
        stepText: '排队中',
        pct: 0,
        since: Date.now(),
        error: '',
      },
    ]);
    renderProjectsGrid();
  }
}

function renderTopHomeVisualCards(grid: HTMLElement, all: ProjectRecord[], query: string): void {
  const hero = document.getElementById('homeHeroSection');
  if (hero) hero.hidden = false;
  $('groupBackBtn').hidden = true;
  $('libraryTitle').textContent = '我的复刻项目';
  $('openExampleBtn').hidden = false;
  $('syncCloudTasksBtn').hidden = false;
  $('libraryFilters').querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
    b.hidden = false;
    b.setAttribute('aria-pressed', String(b.dataset.filter === projectFilter));
  });

  const groups = projectGroups.filter((g) => {
    const matchQuery = `${g.title} ${g.opts.swapName || ''} ${g.items.map((i) => i.title).join(' ')}`.toLowerCase().includes(query);
    const states = g.items.map((i) => itemStatus(i, all));
    return matchQuery && states.some((state) => matchesProjectFilter(state));
  });
  const groupsById = new Set(projectGroups.map((g) => g.id));
  const singles = all.filter((p) => {
    if (p.groupId && groupsById.has(p.groupId)) return false;
    const state = studioStatus(p, runtimeForJob(p.jobId)?.kind);
    return (
      matchesProjectFilter(state) &&
      `${p.title} ${p.swapProductName} ${p.jobId}`.toLowerCase().includes(query)
    );
  });
  const singlePending = batchEntries.filter(
    (e) =>
      !e.groupId &&
      !e.jobId &&
      ['queued', 'running', 'failed'].includes(e.state) &&
      matchesProjectFilter(e.state as StudioStatus) &&
      e.title.toLowerCase().includes(query),
  );

  visibleIds = singles.map((p) => p.jobId);
  syncSelection(selectedJobIds, visibleIds);
  $('selectedCount').textContent = String(selectedJobIds.size);
  $('batchActionBar').hidden = selectedJobIds.size === 0;
  const totalCards = groups.length + singles.length + singlePending.length;
  $('projectCountLabel').textContent = `${totalCards} 个项目`;
  $('page-home').classList.remove('empty-home');

  grid.className = 'projects-grid';
  const groupCardsHtml = groups.map((g) => renderGroupPosterCard(g, all)).join('');
  const pendingCardsHtml = singlePending.map((e) => renderPendingPosterCard(e)).join('');
  const singleCardsHtml = singles.map((p) => renderSinglePosterCard(p)).join('');
  const emptyHtml =
    !all.length && !projectGroups.length && !singlePending.length
      ? '<div class="empty-box" style="grid-column:1/-1">还没有复刻项目，在上方拖入或选择原视频即可开始</div>'
      : '<div class="empty-box" style="grid-column:1/-1">没有符合条件的项目</div>';
  grid.innerHTML = groupCardsHtml + pendingCardsHtml + singleCardsHtml || emptyHtml;
  bindProjectGridActions(grid, null, all);
}

function bindProjectGridActions(grid: HTMLElement, activeGroup: ProjectGroup | null, all: ProjectRecord[]): void {
  grid.querySelectorAll('details').forEach((d) => d.addEventListener('click', (e) => e.stopPropagation()));

  grid.querySelectorAll<HTMLElement>('[data-group]').forEach((el) => {
    el.addEventListener('click', () => {
      activeGroupId = el.dataset.group!;
      selectedJobIds.clear();
      projectFilter = 'all';
      projectSearch = '';
      ($('projectSearchInput') as HTMLInputElement).value = '';
      switchPage('home');
    });
  });

  grid.querySelectorAll<HTMLButtonElement>('[data-delete-group]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const group = projectGroups.find((g) => g.id === b.dataset.deleteGroup);
      if (!group) return;
      if (
        group.items.some((i) =>
          manualPreparingItems.has(i.id) ||
          (i.jobId ? isJobBusy(i.jobId) : batchEntries.some((x) => x.itemId === i.id && ['queued', 'running'].includes(x.state))),
        )
      ) {
        return showToast('项目中有视频正在制作，请先暂停', 'error');
      }
      if (!window.confirm(`确定删除「${group.title}」及其中全部 ${group.items.length} 条视频的项目文件？`)) return;
      void runAction(
        b,
        '删除中',
        async () => {
          for (const item of [...group.items]) {
            if (item.jobId) {
              await window.tkApi.projects.delete(item.jobId);
              projectsById.delete(item.jobId);
              compiledCache.delete(item.jobId);
              removeGroupJob(item.jobId);
            }
          }
          projectGroups = projectGroups.filter((g) => g.id !== group.id);
          persistGroups();
          renderProjectsGrid();
        },
        '批量项目已删除',
      );
    });
  });

  grid.querySelectorAll<HTMLElement>('[data-check-proj]').forEach((chk) => {
    chk.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = chk.dataset.checkProj!;
      if (selectedJobIds.has(id)) selectedJobIds.delete(id);
      else selectedJobIds.add(id);
      renderProjectsGrid();
    });
  });

  grid.querySelectorAll<HTMLButtonElement>('[data-resume-proj]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!requireLogin()) return;
      const id = btn.dataset.resumeProj!;
      const p = projectsById.get(id);
      if (p && studioStatus(p) === 'review') {
        p.refsApprovedForVideo = true;
        await saveProject(p);
      }
      enqueueJobIds([id]);
    });
  });

  grid.querySelectorAll<HTMLButtonElement>('[data-del-proj]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.delProj!;
      const p = projectsById.get(id);
      if (!p || isJobBusy(id)) return;
      if (!window.confirm(`确定删除「${p.title || id}」？这个项目生成的图片和视频会一起删掉。`)) return;
      void runAction(
        btn,
        '删除中',
        async () => {
          await window.tkApi.projects.delete(id);
          projectsById.delete(id);
          removeGroupJob(id);
          compiledCache.delete(id);
          selectedJobIds.delete(id);
          if (activeProject?.jobId === id) activeProject = null;
          renderProjectsGrid();
        },
        '项目已删除',
      );
    });
  });

  grid.querySelectorAll<HTMLElement>('[data-open-proj]').forEach((card) => {
    card.addEventListener('click', () => {
      const p = projectsById.get(card.dataset.openProj!);
      if (!p) return;
      const state = studioStatus(p, runtimeForJob(p.jobId)?.kind);
      void openProject(p.jobId, state === 'completed' ? 'step4' : state === 'review' ? 'step2' : undefined);
    });
  });

  if (activeGroup) {
    document.getElementById('retryGroupPending')?.addEventListener('click', () => {
      if (!requireLogin()) return;
      const ids = activeGroup.items
        .filter((i) => !i.jobId && !manualPreparingItems.has(i.id) && !batchEntries.some((e) => e.itemId === i.id && ['queued', 'running'].includes(e.state)))
        .map((i) => i.id);
      if (activeGroup.mode === 'manual') {
        void (async () => {
          for (const id of ids) await retryGroupItem(activeGroup, id);
        })();
      } else {
        for (const id of ids) void retryGroupItem(activeGroup, id);
      }
    });
    document.getElementById('approveGroupReviewBtn')?.addEventListener('click', async () => {
      if (!requireLogin()) return;
      const groupRecs = all.filter((p) => p.groupId === activeGroup.id || activeGroup.items.some((i) => i.jobId === p.jobId));
      const ids = groupRecs.filter((p) => studioStatus(p, runtimeForJob(p.jobId)?.kind) === 'review' && !isJobBusy(p.jobId)).map((p) => p.jobId);
      for (const id of ids) {
        const p = projectsById.get(id);
        if (p) {
          p.refsApprovedForVideo = true;
          await saveProject(p);
        }
      }
      enqueueJobIds(ids);
    });
    document.getElementById('resumeGroupPausedBtn')?.addEventListener('click', () => {
      if (!requireLogin()) return;
      const groupRecs = all.filter((p) => p.groupId === activeGroup.id || activeGroup.items.some((i) => i.jobId === p.jobId));
      const ids = groupRecs
        .filter((p) => ['paused', 'failed', 'draft'].includes(studioStatus(p, runtimeForJob(p.jobId)?.kind)) && !isJobBusy(p.jobId))
        .map((p) => p.jobId);
      enqueueJobIds(ids);
    });
    document.getElementById('pauseGroupBtn')?.addEventListener('click', requestPause);
    grid.querySelectorAll<HTMLButtonElement>('[data-retry-item]').forEach((b) => {
      b.addEventListener('click', () => void retryGroupItem(activeGroup, b.dataset.retryItem!));
    });
  }
}

function renderProjectsGrid(): void {
  const grid = $('projectsGrid');
  const queue = currentPage === 'queue';
  const all = projectListSorted();
  const query = projectSearch.toLowerCase().trim();

  // 顶层首页（非任务队列、非批次内部）：统一渲染 4 列视觉海报卡片（批量项目为 1 张批次卡 + 单条视频卡）
  if (!activeGroupId && !queue) {
    renderTopHomeVisualCards(grid, all, query);
    return;
  }

  const hero = document.getElementById('homeHeroSection');
  if (hero) hero.hidden = true;

  const activeGroup = projectGroups.find((g) => g.id === activeGroupId) || null;
  $('groupBackBtn').hidden = !activeGroup;
  const groupJobs = activeGroup ? new Set(activeGroup.items.map((i) => i.jobId).filter(Boolean)) : null;
  const filtered = all.filter((p) => {
    if (groupJobs && !groupJobs.has(p.jobId) && p.groupId !== activeGroupId) return false;
    const state = studioStatus(p, runtimeForJob(p.jobId)?.kind);
    if (queue && (state === 'draft' || state === 'completed')) return false;
    return matchesProjectFilter(state) && `${p.title} ${p.swapProductName} ${p.jobId}`.toLowerCase().includes(query);
  });
  const pending = batchEntries.filter(
    (e) =>
      (!activeGroupId || e.groupId === activeGroupId) &&
      !e.jobId &&
      (activeGroupId ? ['queued', 'running'] : ['queued', 'running', 'failed']).includes(e.state) &&
      matchesProjectFilter(e.state as StudioStatus) &&
      e.title.toLowerCase().includes(query),
  );
  visibleIds = filtered.map((p) => p.jobId);
  syncSelection(selectedJobIds, visibleIds);
  $('libraryTitle').textContent = activeGroup ? activeGroup.title : '任务队列';
  $('openExampleBtn').hidden = true;
  $('syncCloudTasksBtn').hidden = true;
  $('libraryFilters').querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
    b.hidden = queue && b.dataset.filter === 'completed';
    b.setAttribute('aria-pressed', String(b.dataset.filter === projectFilter));
  });
  $('projectCountLabel').textContent = activeGroup ? `${activeGroup.items.length} 条` : `${filtered.length + pending.length} 条任务`;
  $('selectedCount').textContent = String(selectedJobIds.size);
  $('batchActionBar').hidden = selectedJobIds.size === 0;
  $('page-home').classList.remove('empty-home');

  const empty = `<div class="empty-box">${queue && !query && projectFilter === 'all' ? '暂无进行中的任务，已完成的作品可在「跨境复刻工作室」查看。' : '没有符合条件的项目'}</div>`;
  const dormant = activeGroup
    ? activeGroup.items.filter(
        (i) =>
          !i.jobId &&
          !pending.some((e) => e.itemId === i.id) &&
          matchesProjectFilter((i.state === 'queued' || i.state === 'running' ? 'paused' : i.state) as StudioStatus) &&
          i.title.toLowerCase().includes(query),
      )
    : [];
  const progress = activeGroup ? groupProgress(activeGroup, all) : '';

  grid.className = 'projects-list';
  grid.innerHTML =
    progress +
    dormant
      .map(
        (i) =>
          `<div class="library-row pending-row"><span class="file-placeholder">MP4</span><div class="project-name"><strong>${escapeHtml(i.title)}</strong><span class="muted">${escapeHtml(i.error || '等待继续准备')}</span></div><button class="btn sm" data-retry-item="${escapeHtml(i.id)}">重试准备</button></div>`,
      )
      .join('') +
    (!filtered.length && !pending.length && !dormant.length
      ? empty
      : pending
          .map(
            (e) =>
              `<div class="library-row pending-row"><span class="file-placeholder">MP4</span><div class="project-name"><strong>${escapeHtml(e.title)}</strong><span class="muted">${escapeHtml(e.error || e.stepText)}</span></div><span class="state-running">排队中</span></div>`,
          )
          .join('') +
        filtered
          .map((p) => {
            const id = escapeHtml(p.jobId);
            const rt = runtimeForJob(p.jobId);
            const state = studioStatus(p, rt?.kind);
            const selected = selectedJobIds.has(p.jobId);
            const done = normalizedCompletedSteps(p).length;
            const next = { completed: '查看成片', review: '确认参考图', paused: '继续制作', failed: '查看原因', running: '查看进度', queued: '查看任务', draft: '打开项目' }[state];
            const detail =
              rt?.kind === 'running'
                ? sinceHtml(rt.text, rt.since)
                : state === 'failed'
                  ? escapeHtml(p.lastError || '查看项目详情')
                  : state === 'review'
                    ? `${p.refJobs.length} 张参考图待确认`
                    : `${done}/4 步 · ${fmtShortDate(p.updatedAt || p.createdAt)}`;
            const pct = state === 'completed' ? 100 : rt && rt.pct >= 0 ? rt.pct : Math.round((done / 4) * 100);
            const barColor = state === 'completed' ? 'var(--green)' : state === 'failed' ? 'var(--red)' : 'var(--violet-solid)';
            return `<article class="library-row ${selected ? 'selected' : ''}" data-open-proj="${id}">
              <input type="checkbox" data-check-proj="${id}" aria-label="选择 ${escapeHtml(p.title)}" ${selected ? 'checked' : ''}>
              ${p.firstFramePath ? `<img class="project-poster" loading="lazy" src="${escapeHtml(toFileUrl(p.firstFramePath))}" alt="">` : '<span class="file-placeholder">MP4</span>'}
              <div class="project-name"><strong>${escapeHtml(p.title)}</strong><span class="muted">${p.durationSec?.toFixed(1) || '—'} 秒 · ${escapeHtml(resolveTargetVideoAspect(p).aspectRatio)}${p.swapProductName ? ' · ' + escapeHtml(p.swapProductName) : ''}</span></div>
              <div class="project-state"><strong class="state-${state}">${statusLabel[state]}</strong><span class="muted">${detail}</span>
              <div class="proj-prog"><div class="${state === 'running' ? 'is-running' : ''}" style="width:${pct}%;background:${barColor}"></div></div></div>
              <button class="btn sm next-action" ${state === 'paused' ? `data-resume-proj="${id}"` : ''}>${next}</button>
              <button class="card-del-btn" data-del-proj="${id}" ${rt ? 'disabled' : ''}>删除</button>
            </article>`;
          })
          .join(''));
  bindProjectGridActions(grid, activeGroup, all);
}

function enqueueJobIds(ids: string[]): void {
  const entries: RunEntry[] = [];
  for (const id of ids) {
    const p = projectsById.get(id);
    if (!p || isJobBusy(id)) continue;
    p.imageModelKey ||= providersState.activeImageKey;
    p.videoModelKey ||= providersState.activeVideoKey;
    if (studioStatus(p) === 'completed') continue;
    entries.push({
      key: `job:${id}:${Date.now().toString(36)}`,
      groupId: p.groupId, itemId: p.groupItemId,
      title: p.title,
      jobId: id,
      state: 'queued',
      stepText: '排队中',
      pct: Math.round((normalizedCompletedSteps(p).length / 4) * 100),
      since: Date.now(),
      error: '',
    });
  }
  if (!entries.length) {
    showToast('选中的项目都已出片或正在制作');
    return;
  }
  enqueueEntries(entries);
  showToast(`已加入 ${entries.length} 条，后台制作中`);
}

document.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    projectFilter = (btn.dataset.filter as StudioStatus | 'all') || 'all';
    selectedJobIds.clear();
    renderProjectsGrid();
  });
});

$('projectSearchInput').addEventListener('input', (e) => {
  selectedJobIds.clear();
  projectSearch = (e.target as HTMLInputElement).value.trim();
  renderProjectsGrid();
});

$('batchSelectAllBtn').addEventListener('click', () => {
  syncSelection(selectedJobIds, visibleIds, true);
  renderProjectsGrid();
});

$('batchClearSelBtn').addEventListener('click', () => {
  selectedJobIds.clear();
  renderProjectsGrid();
});

$('batchDeleteBtn').addEventListener('click', (e) => {
  syncSelection(selectedJobIds, visibleIds);
  const ids = [...selectedJobIds].filter((id) => !isJobBusy(id));
  const skipped = selectedJobIds.size - ids.length;
  if (!ids.length) {
    showToast('选中的项目都在制作中，不能删除', 'error');
    return;
  }
  if (!window.confirm(`确定删除以下 ${ids.length} 个项目及其图片和视频？\n${ids.map(id => projectsById.get(id)?.title).join('\n')}`)) return;
  void runAction(e.currentTarget as HTMLButtonElement, `删除中 0/${ids.length}`, async () => {
    for (const id of ids) {
      await window.tkApi.projects.delete(id);
      projectsById.delete(id);
      removeGroupJob(id);
      compiledCache.delete(id);
      selectedJobIds.delete(id);
      if (activeProject?.jobId === id) activeProject = null;
    }
    renderProjectsGrid();
    showToast(`已删除 ${ids.length} 个项目${skipped ? `，${skipped} 个正在制作的已跳过` : ''}`);
  });
});

$('batchResumeBtn').addEventListener('click', async () => {
  if (!requireLogin()) return;
  const ids = [...selectedJobIds];
  const reviewCount = ids.filter(id => studioStatus(projectsById.get(id)!) === 'review').length;
  if (reviewCount && !window.confirm(`同时确认 ${reviewCount} 个项目的参考图并开始生成视频？`)) return;
  selectedJobIds.clear();
  for (const id of ids) {
    const p = projectsById.get(id);
    if (p && studioStatus(p) === 'review') {
      p.refsApprovedForVideo = true;
      await saveProject(p);
    }
  }
  renderProjectsGrid();
  enqueueJobIds(ids);
});

$('syncCloudTasksBtn').addEventListener('click', (e) => {
  if (!requireLogin()) return;
  void runAction(e.currentTarget as HTMLButtonElement, '同步中', async () => {
    const info = (await window.tkApi.appInfo()) as { projectsRoot?: string };
    const projectsRoot = String(info.projectsRoot || '').replace(/[\\/]+$/, '');
    const res = (await window.tkApi.cloud.listTasks()) as { tasks?: Array<Record<string, unknown>> };
    const remote = res.tasks || [];
    const existingCloudIds = new Set(projectListSorted().map((p) => p.cloudTaskId).filter(Boolean));
    let imported = 0;
    for (const t of remote) {
      const tid = String(t.task_id || '');
      if (!tid || t.status !== 'succeeded' || existingCloudIds.has(tid)) continue;
      const detail = (await window.tkApi.cloud.getTask(tid)) as {
        status: string;
        output?: Record<string, unknown> | null;
        cost_meta?: ProjectRecord['analysisUsage'];
        duration_sec?: number;
      };
      if (!detail.output) continue;
      const jobId = `cloud_${tid.slice(0, 12)}`;
      const rec: ProjectRecord = {
        jobId,
        title: `云端任务_${tid.slice(0, 8)}`,
        createdAt: String(t.created_at || new Date().toISOString()),
        updatedAt: new Date().toISOString(),
        workDir: projectsRoot ? `${projectsRoot}/${jobId}` : '',
        sourceVideoPath: '',
        proxyVideoPath: '',
        audioPath: null,
        firstFramePath: '',
        hookContactSheetPath: '',
        fullSheetPath: '',
        durationSec: Number(detail.duration_sec || t.duration_sec || 15),
        aspectRatio: '9:16',
        zhAspectLabel: '9:16 竖屏',
        width: 1080,
        height: 1920,
        fps: 30,
        cuts: [],
        tier: t.tier === 'quality' ? 'quality' : 'efficiency',
        swapProductName: '',
        swapProductNote: '',
        productImages: [],
        cloudTaskId: tid,
        cloudStatus: 'succeeded',
        cloudOutput: detail.output,
        analysisUsage: detail.cost_meta,
        refJobs: ((detail.output.ref_jobs as StoredRefJob[]) || []).map((r, i) => ({ ...r, index: Number(r.index || i + 1) })),
        localRefFiles: {},
        refOssKeys: {},
        generatedSegVideos: {},
        segVideoVersions: {},
        finalVideoPath: '',
        currentStep: 2,
        completedSteps: [1],
        status: 'draft',
        lastError: '',
      };
      await saveProject(rec);
      imported += 1;
    }
    await loadProjectsAndRender();
    showToast(imported ? `已同步 ${imported} 条云端历史` : '云端历史已是最新');
  });
});

// ---------------- 打开项目 & 工作区顶栏 ----------------
async function getCompiledForProject(proj: ProjectRecord, force = false): Promise<CompiledResult | null> {
  if (!force && compiledCache.has(proj.jobId)) return compiledCache.get(proj.jobId) ?? null;
  const out = proj.cloudOutput;
  if (!out?.storyboard_bundle) {
    compiledCache.set(proj.jobId, null);
    return null;
  }
  const targetAspect = resolveTargetVideoAspect(proj);
  const res = (await window.tkApi.compiler.compile({
    finalAnalysis: out.final_analysis || {},
    bundle: out.storyboard_bundle,
    totalDuration: proj.durationSec || 15,
    jobs: proj.refJobs.length
      ? proj.refJobs
      : [{ index: 1, is_scene_first_frame: true, role: 'first_frame_scene', prompt: '首帧场景参考图' }],
    aspectLabel: targetAspect.zhAspectLabel,
    aspectRatio: proj.aspectRatio || '9:16',
    overrideAspect: proj.videoAspectOverride || 'follow',
    customPrompts: proj.customPrompts || {},
    swapAdaptation: (out.swap_adaptation as Record<string, unknown> | null) || null,
  })) as CompiledResult;
  compiledCache.set(proj.jobId, res);
  return res;
}

function activeCompiledNow(): CompiledResult | null {
  return activeProject ? compiledCache.get(activeProject.jobId) ?? null : null;
}

async function openProject(jobId: string, forcePage?: string): Promise<void> {
  if (openingId === jobId) return;
  const sequence = ++openSequence;
  openingId = jobId;
  const card = document.querySelector<HTMLElement>(`[data-open-proj="${CSS.escape(jobId)}"]`);
  card?.setAttribute('aria-busy', 'true');
  const indicator = document.createElement('span');
  indicator.className = 'tag';
  indicator.innerHTML = '<span class="spinner"></span> 正在打开…';
  card?.prepend(indicator);
  try {
    const proj = await getProject(jobId);
    if (sequence !== openSequence) return;
    if (!proj) {
      showToast('项目文件不存在', 'error');
      return;
    }
    const compiled = await getCompiledForProject(proj);
    if (sequence !== openSequence) return;
    activeProject = proj;
    manualComposeClips = [];
    if (compiled?.segments.length && !compiled.segments.some((s) => s.index === activeSegIndex)) {
      activeSegIndex = compiled.segments[0].index;
    }
    ($('modelFormatSelect') as HTMLSelectElement).value = getActiveDialect(proj);
    const target = forcePage || `step${Math.max(1, Math.min(4, proj.currentStep || 1))}`;
    switchPage(target);
    const rt = runtimeForJob(proj.jobId);
    if (rt?.kind === 'running') setWorkspaceStatus(rt.text, rt.since);
    else if (proj.status === 'failed' && proj.lastError) setWorkspaceStatus(`上次出错：${proj.lastError}`);
    else setWorkspaceStatus('准备就绪');
  } catch (err) {
    if (sequence === openSequence) showToast('打开项目失败，' + cleanErr(err), 'error');
  } finally {
    indicator.remove();
    card?.removeAttribute('aria-busy');
    if (sequence === openSequence) openingId = '';
  }
}

function updateWorkspaceChrome(): void {
  if (!activeProject) return;
  $('workspaceBackBtn').textContent = activeProject.groupId ? '← 返回批次' : '← 项目';
  $('toolbarProjTitle').textContent = activeProject.title || '未命名项目';
  const badge = $('toolbarSwapBadge');
  badge.hidden = !activeProject.swapProductName;
  if (activeProject.swapProductName) badge.textContent = `换品 · ${activeProject.swapProductName}`;

  const doneSteps = normalizedCompletedSteps(activeProject);
  const curNum = Math.max(1, Math.min(4, Number(currentPage.replace('step', '')) || activeProject.currentStep || 1));
  document.querySelectorAll<HTMLButtonElement>('#stepperNav .step-item').forEach((btn) => {
    const n = Number((btn.dataset.nav || '').replace('step', ''));
    btn.classList.toggle('is-active', n === curNum);
    btn.classList.toggle('is-done', doneSteps.includes(n));
  });

  const imgAct = resolveActiveModel('image', activeProject);
  const vidAct = resolveActiveModel('video', activeProject);
  $('workspaceModelHint').textContent = `图片：${imgAct ? imgAct.model.name : '请选择可用模型'} ｜ 视频：${vidAct ? vidAct.model.name : '请选择可用模型'}`;
  updateRunningUi();
}

function setWorkspaceStatus(msg: string, since = 0): void {
  const el = $('workspaceStatusLine');
  if (since) {
    el.dataset.since = String(since);
    el.dataset.label = msg;
    el.textContent = `${msg} · 已用 ${fmtElapsed(Date.now() - since)}`;
  } else {
    delete el.dataset.since;
    delete el.dataset.label;
    el.textContent = msg;
  }
}

$('btnViewSource').addEventListener('click', () => {
  if (!activeProject?.sourceVideoPath) {
    showToast('这个项目没有本地原视频文件', 'error');
    return;
  }
  ($('sourceModalVideo') as HTMLVideoElement).src = toFileUrl(activeProject.sourceVideoPath);
  $('sourceVideoModal').hidden = false;
});

$('btnToolbarOneClick').addEventListener('click', async () => {
  const project = activeProject;
  if (project && studioStatus(project) === 'completed') return switchPage('step4');
  if (!project || !requireLogin()) return;
  if (manualBusy.has(project.jobId)) {
    showToast('当前还有手动操作没做完', 'error');
    return;
  }
  if (studioStatus(project) === 'review') {
    project.refsApprovedForVideo = true;
    await saveProject(project);
  }
  enqueueJobIds([project.jobId]);
  setWorkspaceStatus('已加入自动制作，剩下的步骤会自动完成');
});

$('btnToolbarPause').addEventListener('click', async () => {
  const p = activeProject;
  if (!p) return;
  const entry = batchEntries.find(e => e.jobId === p.jobId && ['queued', 'running'].includes(e.state));
  if (!entry) return;
  entry.pause = true;
  if (entry.state === 'queued') {
    p.status = 'paused';
    p.awaitingReview = false;
    setEntry(entry, {state: 'paused', stepText: '已暂停'});
    await saveProject(p);
  } else {
    updateRunningUi();
    showToast('本项目将在当前步骤结束后暂停，其他项目继续制作');
  }
});

// ---------------- 第 1 步：原片分析 ----------------
function renderStep1(): void {
  if (!activeProject) return;
  const vid = $('step1SourceVideo') as HTMLVideoElement;
  if (activeProject.sourceVideoPath) {
    const url = toFileUrl(activeProject.sourceVideoPath);
    if (vid.src !== url) vid.src = url;
  } else {
    vid.removeAttribute('src');
  }

  const cuts = activeProject.cuts || [];
  const total = Math.max(1, activeProject.durationSec || 15);
  $('step1CutBadge').textContent = cuts.length ? `已识别 ${cuts.length + 1} 个镜头` : '单镜连续视频';
  $('step1PrepMeta').textContent =
    `${activeProject.width}×${activeProject.height} · ${activeProject.durationSec.toFixed(1)} 秒 · ${activeProject.zhAspectLabel}` +
    (cuts.length ? ` · 切点：${cuts.map((c) => c.toFixed(1) + 's').join(' / ')}` : '');

  const points = [0, ...cuts.filter((c) => c > 0.2 && c < total - 0.2), total];
  const timeline = $('step1CutTimeline');
  timeline.innerHTML = points
    .slice(0, -1)
    .map((start, idx) => {
      const end = points[idx + 1];
      return `<div class="cut-bar" style="flex:${Math.max(0.5, end - start)}" data-seek="${start}" title="点击跳到 ${start.toFixed(1)}s">镜${idx + 1}</div>`;
    })
    .join('');
  timeline.querySelectorAll<HTMLElement>('[data-seek]').forEach((bar) => {
    bar.addEventListener('click', () => {
      timeline.querySelectorAll('.cut-bar').forEach((b) => b.classList.remove('is-active'));
      bar.classList.add('is-active');
      vid.currentTime = Number(bar.dataset.seek || 0);
      void vid.play().catch(() => undefined);
    });
  });

  // 分析按钮状态
  const btn = $('runCloudAnalyzeBtn') as HTMLButtonElement;
  const busy = analyzeBusy.get(activeProject.jobId);
  if (busy) {
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span> ${escapeHtml(busy.text)}`;
  } else {
    btn.disabled = false;
    const price = analysisCost([activeProject.durationSec]);
    btn.textContent = activeProject.cloudOutput ? `↻ 重新分析 · ${price} 积分` : `分析原片 · 最多 ${price} 积分`;
  }
  renderStep1Detail();
  syncWorkspaceLocks();
}

function renderStep1Detail(): void {
  const body = $('step1DetailBody');
  const statusEl = $('step1AnalyzeStatus');
  if (!activeProject) return;
  const busy = analyzeBusy.get(activeProject.jobId);
  if (busy) {
    statusEl.innerHTML = sinceHtml(busy.text, busy.since);
    body.innerHTML = `<div class="busy-box"><span class="spinner lg"></span><span>正在分析画面、台词与分镜，一般 1–3 分钟</span></div>`;
    return;
  }
  if (!activeProject.cloudOutput) {
    statusEl.textContent = activeProject.cloudStatus === 'failed' ? '上次分析失败' : '';
    body.innerHTML = `<div class="empty-box">${
      activeProject.cloudStatus === 'failed' && activeProject.lastError
        ? `上次分析失败：${escapeHtml(activeProject.lastError)}<br/>可以点左侧按钮重试（失败不扣积分）`
        : '点击「分析原片」，自动提取画面镜头、原声台词和人物设定'
    }</div>`;
    return;
  }

  const usage = activeProject.analysisUsage;
  const labels: Record<string, string> = { asr: '转写', stage1: '原片', stage15: '换品', stage2: '参考图规划', stage4: '分镜' };
  const summaryText = usage?.cache_hit === 'full' ? '复用完整分析 · 0 积分 · 0 Token'
    : usage?.cache_hit === 'source' ? '已复用原片拆解和转写' : '分析已完成 ✓';
  statusEl.textContent = [summaryText, ...(usage?.stages || []).map(s =>
    `${labels[s.stage] || s.stage} ${s.elapsed_sec}s` +
    (s.stage === 'asr' ? '' : `（输入 ${s.input_tokens} / 输出 ${s.output_tokens} Token）`))].join(' · ');
  const out = activeProject.cloudOutput;
  // 字段名与云端 Stage1 输出一致：shots[shot_index,start_time,end_time,camera,visual,action_stages,state_transition]、
  // audio_timeline[start_time,end_time,type,speaker,content]、video_summary.theme、顶层 people / ref_jobs / swap_adaptation
  const fa = (out.final_analysis || {}) as Record<string, unknown>;
  const shots = (Array.isArray(fa.shots) ? fa.shots : []) as Array<Record<string, unknown>>;
  const audioLines = (Array.isArray(fa.audio_timeline) ? fa.audio_timeline : []) as Array<Record<string, unknown>>;
  const people = (Array.isArray(out.people) ? out.people : []) as Array<Record<string, unknown>>;
  const refJobs = (Array.isArray(out.ref_jobs) ? out.ref_jobs : []) as Array<Record<string, unknown>>;
  const summary = (fa.video_summary || {}) as Record<string, unknown>;
  const swap = (out.swap_adaptation || null) as Record<string, unknown> | null;
  const timeRange = (a: unknown, b: unknown): string => `${escapeHtml(a || '--')} – ${escapeHtml(b || '--')}`;

  if (step1Subtab === 'shots') {
    if (!shots.length) {
      body.innerHTML = '<div class="empty-box">已完成分析，可以进入第 2 步看参考图</div>';
      return;
    }
    body.innerHTML =
      (summary.theme
        ? `<div class="shot-row"><strong>视频讲了什么</strong><div class="mt-8">${escapeHtml(summary.theme)}</div></div>`
        : '') +
      shots
        .map((s, i) => {
          const stages = (Array.isArray(s.action_stages) ? s.action_stages : []) as Array<Record<string, unknown>>;
          const st = s.state_transition as Record<string, unknown> | null;
          return `
          <div class="shot-row">
            <div class="row-between">
              <strong>镜 ${escapeHtml(s.shot_index ?? i + 1)}</strong>
              <span class="muted mono">${timeRange(s.start_time, s.end_time)}</span>
            </div>
            ${s.camera ? `<div class="muted mt-8">镜头：${escapeHtml(s.camera)}</div>` : ''}
            <div class="mt-8">${escapeHtml(s.visual || '')}</div>
            ${
              stages.length
                ? `<div class="mt-8" style="display:flex;flex-direction:column;gap:4px">${stages
                    .map(
                      (a) =>
                        `<div style="font-size:12px"><span class="mono muted">${escapeHtml(a.time || '')}</span> ${escapeHtml(a.action || '')}</div>`,
                    )
                    .join('')}</div>`
                : ''
            }
            ${
              st && (st.before_visual || st.after_visual)
                ? `<div class="mt-8" style="font-size:12px;color:#fcd34d">变化：${escapeHtml(st.before_visual || '')} → ${escapeHtml(st.after_visual || '')}</div>`
                : ''
            }
          </div>`;
        })
        .join('');
    return;
  }

  if (step1Subtab === 'audio') {
    if (!audioLines.length) {
      body.innerHTML = '<div class="empty-box">原视频没有检测到声音内容</div>';
      return;
    }
    // 与云端/编译器同一套替换规则（长句优先、英文词边界、忽略大小写），这里显示的就是最终会念的台词
    const repPairs = ((Array.isArray(swap?.dialogue_replacements) ? swap?.dialogue_replacements : []) as Array<
      Record<string, unknown>
    >)
      .map((r) => ({ src: String(r.original || '').trim(), dst: String(r.replacement || '').trim() }))
      .filter((p) => p.src && p.dst && p.src.toLowerCase() !== p.dst.toLowerCase())
      .sort((a, b) => b.src.length - a.src.length);
    const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const replaced = (text: string): string => {
      let outText = text;
      for (const { src, dst } of repPairs) {
        const isAscii = /^[A-Za-z0-9]/.test(src) && /[A-Za-z0-9]$/.test(src);
        const pat = isAscii ? new RegExp(`(?<![A-Za-z0-9])${escRe(src)}(?![A-Za-z0-9])`, 'gi') : new RegExp(escRe(src), 'gi');
        outText = outText.replace(pat, () => dst);
      }
      return outText;
    };
    body.innerHTML = audioLines
      .map((l) => {
        const content = String(l.content || '');
        const isSpeech = l.include_in_dialogue !== false && /口播|画外音|旁白|对白/.test(String(l.type || ''));
        const newText = isSpeech ? replaced(content) : content;
        return `
        <div class="shot-row">
          <div class="row-between">
            <span class="tag ${isSpeech ? 'ai' : ''}">${escapeHtml(l.type === 'bgm_vocal' ? '背景歌声 · 不进入口播' : l.type || '声音')}${l.language ? ' · ' + escapeHtml(l.language) : ''}${l.speaker ? ` · ${escapeHtml(l.speaker)}` : ''}</span>
            <span class="muted mono">${timeRange(l.start_time, l.end_time)}</span>
          </div>
          <div class="mt-8">${escapeHtml(content)}</div>
          ${newText !== content ? `<div class="mt-8" style="color:#6ee7b7">换品后：${escapeHtml(newText)}</div>` : ''}
        </div>`;
      })
      .join('');
    return;
  }

  if (step1Subtab === 'people') {
    const firstJob = refJobs.find((j) => j.is_scene_first_frame);
    const head =
      firstJob && (firstJob.rolled_character_summary || firstJob.new_scene_summary)
        ? `<div class="shot-row">
            <strong>复刻时会换成</strong>
            ${firstJob.rolled_character_summary ? `<div class="mt-8"><span class="muted">新人物：</span>${escapeHtml(firstJob.rolled_character_summary)}</div>` : ''}
            ${firstJob.new_scene_summary ? `<div class="mt-8"><span class="muted">新环境：</span>${escapeHtml(firstJob.new_scene_summary)}</div>` : ''}
          </div>`
        : '';
    if (!people.length && !head) {
      body.innerHTML = '<div class="empty-box">人物与场景信息已经整理进第 2 步的参考图描述里</div>';
      return;
    }
    body.innerHTML =
      head +
      people
        .map((c, i) => {
          const meta = [c.gender === 'female' ? '女' : c.gender === 'male' ? '男' : '', c.age_group ? `${c.age_group} 岁` : '']
            .filter(Boolean)
            .join(' · ');
          return `
          <div class="shot-row">
            <div class="row-between">
              <strong>${escapeHtml(c.speaker_code || c.id || `人物 ${i + 1}`)}</strong>
              <span class="muted">${escapeHtml(meta)}</span>
            </div>
            <div class="mt-8">${escapeHtml(c.appearance || '')}</div>
          </div>`;
        })
        .join('');
    return;
  }

  if (!activeProject.swapProductName && !swap) {
    body.innerHTML = '<div class="empty-box">当前是按原品复刻，没有换品改动</div>';
    return;
  }
  const reps = (Array.isArray(swap?.dialogue_replacements) ? swap?.dialogue_replacements : []) as Array<Record<string, unknown>>;
  const acts = (Array.isArray(swap?.shot_action_adaptations) ? swap?.shot_action_adaptations : []) as Array<Record<string, unknown>>;
  body.innerHTML = `
    <div class="shot-row">
      <strong>新商品：${escapeHtml(activeProject.swapProductName || '已传商品图')}</strong>
      ${activeProject.swapProductNote ? `<div class="muted mt-8">卖点说明：${escapeHtml(activeProject.swapProductNote)}</div>` : ''}
      ${swap?.summary ? `<div class="mt-8">${escapeHtml(swap.summary)}</div>` : ''}
    </div>
    ${
      reps.length
        ? `<div class="shot-row"><strong>台词改动（${reps.length} 处）</strong>${reps
            .map(
              (r) =>
                `<div class="mt-8" style="font-size:12px"><span style="color:#fca5a5;text-decoration:line-through">${escapeHtml(r.original || '')}</span> → <span style="color:#6ee7b7">${escapeHtml(r.replacement || '')}</span></div>`,
            )
            .join('')}</div>`
        : ''
    }
    ${
      acts.length
        ? `<div class="shot-row"><strong>动作改动（${acts.length} 处）</strong>${acts
            .map((a) => `<div class="mt-8" style="font-size:12px">镜 ${escapeHtml(a.shot_index || '')}：${escapeHtml(a.adapted_action || '')}</div>`)
            .join('')}</div>`
        : ''
    }
    ${!reps.length && !acts.length ? '<div class="empty-box">新商品和原片没有冲突，台词和动作都不用改</div>' : ''}`;
}

document.querySelectorAll<HTMLButtonElement>('#step1Subtabs .subtab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#step1Subtabs .subtab').forEach((b) => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    step1Subtab = (btn.dataset.s1tab as typeof step1Subtab) || 'shots';
    renderStep1Detail();
  });
});

/**
 * 重置项目下游产物（重新分析或换品后必须清空旧参考图、旧片段与旧成片，避免新旧混剪）。
 */
function resetDownstreamForProject(proj: ProjectRecord): void {
  proj.localRefFiles = {};
  proj.refOssKeys = {};
  proj.generatedSegVideos = {};
  proj.segVideoVersions = {};
  proj.l0QcBySeg = {};
  proj.customPrompts = {};
  proj.promptHistory = {};
  proj.refsApprovedForVideo = false;
  proj.awaitingReview = false;
  proj.finalVideoPath = '';
  proj.jianyingDraftDir = '';
  proj.completedSteps = [1];
  proj.currentStep = 2;
  proj.status = 'draft';
  proj.lastError = '';
  // Retain counters so a new analysis never reuses paid media from a previous run.
  compiledCache.delete(proj.jobId);
}

/**
 * 换品商品图智能处理：
 * - 若用户上传的商品图已是纯白底（或透明底）：无损居中铺白到目标画幅并直通复用，省 2 积分且不走形；
 * - 若是场景实拍图/非白底图：不直接填入 localRefFiles，留给第 2 步走 AI 白底提取（以用户商品图为参考）。
 */
async function tryPreFillCleanWhiteProducts(proj: ProjectRecord): Promise<void> {
  if (!proj.productImages.length || !proj.workDir) return;
  const prodJobs = proj.refJobs.filter(
    (j) =>
      !j.is_scene_first_frame &&
      j.mode !== 'product_swap_white_edit' &&
      j.mode !== 'non_first_frame_person_edit' &&
      (j.role === 'product_white_bg' || !j.role),
  );
  if (!prodJobs.length) return;
  const targetAspect = resolveTargetVideoAspect(proj).aspectRatio;
  for (let i = 0; i < prodJobs.length; i += 1) {
    const job = prodJobs[i];
    const imgIdx =
      typeof job.product_image_index === 'number' &&
      job.product_image_index >= 0 &&
      job.product_image_index < proj.productImages.length
        ? job.product_image_index
        : i;
    const srcImg = proj.productImages[imgIdx] || proj.productImages[0];
    if (!srcImg || proj.localRefFiles[job.index]) continue;
    try {
      const outPath = `${proj.workDir}/02_refs/ref_${String(job.index).padStart(2, '0')}_white_pad.png`;
      const check = (await window.tkApi.media.prepareWhiteProduct({
        imagePath: srcImg,
        aspectRatio: targetAspect || '9:16',
        outPath,
      })) as { isCleanWhite?: boolean; paddedPath?: string };
      if (check?.isCleanWhite && check.paddedPath) {
        proj.localRefFiles[job.index] = check.paddedPath;
      }
    } catch {
      // 检测失败时安全退回第 2 步 AI 白底提取
    }
  }
}

function formatAnalyzeStageLabel(stage: unknown): string {
  const s = String(stage || '').trim().toLowerCase();
  if (s === 'waiting_slot' || s === 'queued') return '云端排队中';
  if (s === 'asr_funasr') return '语音转写中';
  if (s === 'stage1_analyze') return 'AI 看片拆镜中';
  if (s === 'stage15_swap') return '换品适配中';
  if (s === 'stage2_refs') return '规划参考图中';
  if (s === 'stage4_storyboard' || s === 'planning_storyboard') return '编排分镜中';
  if (s === 'completed') return '整理结果中';
  return '分析中';
}

async function runCloudAnalyzeForProject(
  proj: ProjectRecord,
  onProgress?: (pct: number) => void,
): Promise<void> {
  if (!proj.proxyVideoPath) throw new Error('这个项目没有本地原视频，不能重新分析');
  const since = Date.now();
  let taskId = '';

  // A failed poll must never turn into a second billable analysis.
  if (proj.cloudTaskId && proj.cloudStatus === 'running') taskId = proj.cloudTaskId;

  if (!taskId) {
    analyzeBusy.set(proj.jobId, { text: '上传视频中', since });
    refreshStepIfShowing(proj, 1);
  }
  try {
    if (!taskId) {
      const created = (await window.tkApi.cloud.submitPack({
        requestId: mediaRequestId(proj, 'analysis'),
        sourceHash: proj.sourceHash,
        forceNew: Boolean(proj.cloudOutput),
        tier: proj.tier,
        durationSec: proj.durationSec,
        aspectRatio: proj.aspectRatio,
        proxyVideoPath: proj.proxyVideoPath,
        audioPath: proj.audioPath,
        firstFramePath: proj.firstFramePath,
        hookContactSheetPath: proj.hookContactSheetPath,
        fullSheetPath: proj.fullSheetPath,
        productImagePaths: proj.productImages,
        productAngles: proj.productAngles || [],
        targetLanguage: proj.targetLanguage || '',
        cuts: proj.cuts,
        swapProductName: proj.swapProductName,
        swapProductNote: proj.swapProductNote,
      })) as { task_id: string };
      taskId = created.task_id;
      proj.cloudTaskId = taskId;
      proj.cloudStatus = 'running';
      await saveProject(proj);
      refreshCreditsSoon();
    }

    for (let i = 0; i < 150; i += 1) {
      const t = (await window.tkApi.cloud.getTask(taskId)) as {
        status: string;
        progress: number;
        progress_stage?: string;
        cost_meta?: ProjectRecord['analysisUsage'];
        output: Record<string, unknown> | null;
        error_msg: string | null;
      };
      const pct = Math.max(0, Math.min(100, Number(t.progress || 0)));
      const stageLabel = `${formatAnalyzeStageLabel(t.progress_stage)} ${pct}%`;
      analyzeBusy.set(proj.jobId, { text: stageLabel, since });
      onProgress?.(pct);
      if (activeProject?.jobId === proj.jobId && currentPage === 'step1') {
        const statusEl = document.getElementById('step1AnalyzeStatus');
        if (statusEl) statusEl.innerHTML = sinceHtml(stageLabel, since);
        const btn = document.getElementById('runCloudAnalyzeBtn');
        if (btn) btn.innerHTML = `<span class="spinner"></span> ${escapeHtml(stageLabel)}`;
      }

      if (t.status === 'succeeded' && t.output) {
        const wasAnalyzed = Boolean(proj.cloudOutput);
        proj.cloudStatus = 'succeeded';
        bumpMediaRequest(proj, 'analysis');
        proj.cloudOutput = t.output;
        proj.analysisUsage = t.cost_meta;
        if (wasAnalyzed) {
          resetDownstreamForProject(proj);
        }
        proj.refJobs = (
          (t.output.ref_jobs as StoredRefJob[]) || [
            { index: 1, is_scene_first_frame: true, role: 'first_frame_scene', prompt: '写实开场首帧图' },
          ]
        ).map((r, idx) => ({ ...r, index: Number(r.index || idx + 1) }));
        await tryPreFillCleanWhiteProducts(proj);
        markStepDone(proj, 1);
        proj.currentStep = Math.max(proj.currentStep, 2);
        proj.lastError = '';
        if (proj.status === 'failed') proj.status = 'draft';
        await saveProject(proj);
        await getCompiledForProject(proj, true);
        refreshCreditsSoon();
        return;
      }
      if (t.status === 'failed') {
        proj.cloudStatus = 'failed';
        bumpMediaRequest(proj, 'analysis');
        proj.lastError = t.error_msg || '分析失败';
        await saveProject(proj);
        refreshCreditsSoon();
        throw new Error(`分析失败（积分已退回）：${t.error_msg || '请稍后重试'}`);
      }
      await sleep(2500);
    }
    throw new Error('分析等太久了，请稍后再看');
  } finally {
    analyzeBusy.delete(proj.jobId);
    refreshStepIfShowing(proj, 1);
  }
}

async function startAnalyzeManually(proj: ProjectRecord): Promise<void> {
  if (!guardManual(proj)) return;
  if (analyzeBusy.has(proj.jobId)) return;
  try {
    await trackManual(proj, '原片分析中', () => runCloudAnalyzeForProject(proj));
    if (activeProject?.jobId === proj.jobId) setWorkspaceStatus('原片分析完成，可以进入第 2 步');
    showToast(`「${proj.title}」原片分析完成`);
  } catch (err) {
    const msg = cleanErr(err);
    if (!proj.cloudOutput) { proj.status = 'failed'; proj.lastError = msg; await saveProject(proj); }
    if (activeProject?.jobId === proj.jobId) setWorkspaceStatus(msg);
    showToast(msg, 'error');
  }
}

$('runCloudAnalyzeBtn').addEventListener('click', () => {
  if (!activeProject || !requireLogin()) return;
  const forceNew = Boolean(activeProject.cloudOutput) && activeProject.cloudStatus !== 'running';
  if (forceNew && !window.confirm('重新分析会再次计费，并重置当前项目的参考图、提示词历史和视频记录。确定继续？')) return;
  void startAnalyzeManually(activeProject);
});

const officialMediaSemaphore = createSemaphore(10);
const officialImageSemaphore = createSemaphore(2);

function parseShotSecLoose(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
  const s = String(val ?? '').trim().replace(/[sS]$/, '');
  if (!s) return null;
  if (s.includes(':')) {
    const parts = s.split(':').map(Number);
    if (parts.some((n) => !Number.isFinite(n))) return null;
    if (parts.length === 2) return Math.max(0, parts[0] * 60 + parts[1]);
    if (parts.length === 3) return Math.max(0, parts[0] * 3600 + parts[1] * 60 + parts[2]);
    return null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? Math.max(0, n) : null;
}

function resolveNonFirstFrameSourceSec(proj: ProjectRecord, job: StoredRefJob): number | null {
  if (typeof job.source_frame_sec === 'number' && Number.isFinite(job.source_frame_sec) && job.source_frame_sec > 0.05) {
    return job.source_frame_sec;
  }
  const fa = (proj.cloudOutput?.final_analysis || {}) as { shots?: Array<Record<string, unknown>> };
  const shots = Array.isArray(fa.shots) ? fa.shots : [];
  if (shots.length >= 2) {
    // Fallback to Shot 2's midpoint when cloud omitted source_frame_sec on a non-first-frame ref
    const sh = shots[1];
    const st = parseShotSecLoose(sh.start_time ?? sh.start_sec ?? sh.start);
    const ed = parseShotSecLoose(sh.end_time ?? sh.end_sec ?? sh.end);
    if (st !== null) {
      const end = ed !== null && ed > st ? ed : st + 2.0;
      const mid = Number((st + (end - st) * 0.55).toFixed(2));
      if (mid > 0.05) return mid;
    }
  }
  return typeof job.source_frame_sec === 'number' && job.source_frame_sec >= 0 ? job.source_frame_sec : null;
}

// ---------------- 第 2 步：参考图 ----------------
async function buildRefInputsForJob(proj: ProjectRecord, job: StoredRefJob): Promise<string[]> {
  const inputs: string[] = [];
  if (job.is_scene_first_frame) {
    // 按云端给的模式决定传哪些图、什么顺序（和提示词里的「参考图 1/2」对应）：
    // - 纯文图片：不传图
    // - 换品首帧：[原片首帧, 新商品图 1..3]
    // - 其他首帧改图：只传原片首帧
    if (job.mode === 'first_frame_scene_t2i' || job.use_source_image === false) return inputs;
    let firstFrameToUse = proj.firstFramePath;
    // If cloud Stage 1 detected a <=0.28s cover flash frame, extract Shot 2's real opening frame automatically
    if (
      job.cover_flash_skipped &&
      typeof job.effective_start_sec === 'number' &&
      job.effective_start_sec > 0 &&
      proj.sourceVideoPath &&
      proj.workDir
    ) {
      const effOut = `${proj.workDir}/00_prep/effective_first_frame.jpg`;
      try {
        await window.tkApi.media.extractFrame({
          videoPath: proj.sourceVideoPath,
          sec: Number((job.effective_start_sec + 0.05).toFixed(3)),
          outPath: effOut,
        });
        firstFrameToUse = effOut;
      } catch {
        // Fall back to existing firstFramePath
      }
    }
    if (!firstFrameToUse) throw new Error('这个项目缺少本地原片首帧，请点「传本地图」上传首帧或重新导入原视频');
    inputs.push(firstFrameToUse);
    if (job.mode === 'first_frame_product_swap_scene') {
      for (const p of proj.productImages.slice(0, 3)) inputs.push(p);
    }
    return inputs;
  }
  if (job.mode === 'product_swap_white_edit') {
    // 非首帧人/手/脚+商品互动白底换品：[原片该帧, 新商品图1(+图2，优先匹配 product_image_index)]
    let sourceFrame = proj.firstFramePath;
    const srcSec = resolveNonFirstFrameSourceSec(proj, job);
    if (srcSec !== null && proj.sourceVideoPath && proj.workDir) {
      const frameOut = `${proj.workDir}/00_prep/ref_${job.index}_src_${srcSec.toFixed(1)}s.jpg`;
      try {
        await window.tkApi.media.extractFrame({
          videoPath: proj.sourceVideoPath,
          sec: srcSec,
          outPath: frameOut,
        });
        sourceFrame = frameOut;
      } catch {
        // 抽帧失败安全回退首帧
      }
    }
    return assembleProductSwapWhiteEditInputs(sourceFrame, proj.productImages, job.product_image_index);
  }
  if (
    job.mode !== 'non_first_frame_person_edit' &&
    proj.productImages.length > 0 &&
    (job.role === 'product_white_bg' || !job.role)
  ) {
    const matched = selectMatchedProductImages(
      proj.productImages,
      job.product_image_index,
      typeof job.product_image_index === 'number' ? 1 : 3,
    );
    inputs.push(...matched);
  } else if (job.use_source_image || job.mode === 'non_first_frame_person_edit') {
    const srcSec = resolveNonFirstFrameSourceSec(proj, job);
    if (srcSec !== null && proj.sourceVideoPath && proj.workDir) {
      const frameOut = `${proj.workDir}/00_prep/ref_${job.index}_src_${srcSec.toFixed(1)}s.jpg`;
      try {
        await window.tkApi.media.extractFrame({
          videoPath: proj.sourceVideoPath,
          sec: srcSec,
          outPath: frameOut,
        });
        inputs.push(frameOut);
        return inputs;
      } catch {
        // 抽帧失败则安全回退到首帧
      }
    }
    if (proj.firstFramePath) inputs.push(proj.firstFramePath);
  }
  return inputs;
}

function refJobTitle(job: StoredRefJob): string {
  if (job.is_scene_first_frame) {
    if (job.mode === 'first_frame_scene_t2i') return '开头首帧图（换人换景·直接生成）';
    if (job.mode === 'first_frame_product_swap_scene') return '开头首帧图（换人换景换品·参考原片构图）';
    return '开头首帧图（换人换景·参考原片构图）';
  }
  if (job.mode === 'product_swap_white_edit') return '人品互动白底图（换品保留姿态）';
  if (job.mode === 'non_first_frame_person_edit') return '人物白底参考图';
  if (job.role === 'product_white_bg') return '商品白底图';
  return job.role || '参考图';
}

function isWhiteBgRefJobLocal(job: StoredRefJob): boolean {
  return isWhiteBgRefJobMode(job);
}

async function generateRefForProject(proj: ProjectRecord, job: StoredRefJob, canSubmit = () => true): Promise<void> {
  const idx = Number(job.index || 1);
  const busyKey = `${proj.jobId}|${idx}`;
  refBusy.set(busyKey, { text: '正在生成', since: Date.now() });
  refreshStepIfShowing(proj, 2);
  const reqKey = `ref${idx}`;
  try {
    let res: { localPath: string; sizeBytes: number; ossKey?: string };
    try {
      const refImagePaths = await buildRefInputsForJob(proj, job);
      const targetAspect = resolveTargetVideoAspect(proj);
      const isOfficialImg = Boolean(resolveActiveModel('image', proj)?.provider.isOfficial ?? true);
      const runImg = async () => {
        // A pause or another failure may have occurred while waiting for the shared slot.
        if (!canSubmit()) return;
        return window.tkApi.providers.generateImage({
          modelKey: proj.imageModelKey,
          prompt: job.prompt || '高清写实实拍参考图',
          aspectRatio: targetAspect.aspectRatio || '9:16',
          refImagePaths,
          workDir: proj.workDir,
          filename: `ref_${String(idx).padStart(2, '0')}_${Date.now().toString(36)}.png`,
          requestId: mediaRequestId(proj, reqKey),
          isWhiteBg: isWhiteBgRefJobLocal(job),
        }) as Promise<{ localPath: string; sizeBytes: number; ossKey?: string }>;
      };
      const image = isOfficialImg ? await officialImageSemaphore.run(() => officialMediaSemaphore.run(runImg)) : await runImg();
      if (!image) return;
      res = image;
    } catch (err) {
      if (!shouldKeepRequestId(cleanErr(err))) {
        bumpMediaRequest(proj, reqKey);
        await saveProject(proj).catch(() => undefined);
      }
      throw err;
    }
    bumpMediaRequest(proj, reqKey);

    proj.localRefFiles[idx] = res.localPath;
    if (res.ossKey) proj.refOssKeys[idx] = res.ossKey;
    else delete proj.refOssKeys[idx];
    if (proj.refJobs.every((j) => Boolean(proj.localRefFiles[j.index]))) {
      markStepDone(proj, 2);
      proj.currentStep = Math.max(proj.currentStep, 3);
    }
    await saveProject(proj);
    refreshCreditsSoon();
  } finally {
    refBusy.delete(busyKey);
    refreshStepIfShowing(proj, 2);
  }
}

$('projectImageModel').addEventListener('change', () => {
  if (!activeProject) return;
  activeProject.imageModelKey = ($('projectImageModel') as HTMLSelectElement).value;
  void saveProject(activeProject).then(() => renderStep2());
});

function renderStep2(): void {
  const imageModel = $('projectImageModel') as HTMLSelectElement;
  populateModelDropdown(imageModel, 'image', '');
  if (activeProject?.imageModelKey) imageModel.value = activeProject.imageModelKey;
  if (activeProject) {
    const { refJobs, localRefFiles } = activeProject;
    const n = refJobs.filter(job => !localRefFiles[job.index]).length;
    $('genAllRefsBtn').hidden = !n;
    $('genAllRefsBtn').textContent = `生成 ${n} 张参考图` + (resolveActiveModel('image', activeProject)?.provider.isOfficial ? ` · 约 ${2*n} 积分` : '');
  }
  const grid = $('refJobsGrid');
  if (!activeProject || !activeProject.refJobs.length) {
    grid.innerHTML = '<div class="empty-box" style="grid-column:1/-1">先完成第 1 步原片分析，这里会自动列出需要的参考图</div>';
    syncWorkspaceLocks();
    return;
  }
  const proj = activeProject;
  const locked = isJobBusy(proj.jobId);

  grid.innerHTML = '';
  for (const job of proj.refJobs) {
    const idx = Number(job.index || 1);
    const localPath = proj.localRefFiles[idx] || '';
    const busy = refBusy.get(`${proj.jobId}|${idx}`);
    const card = document.createElement('div');
    card.className = 'asset-card';
    card.innerHTML = `
      <div class="row-between">
        <div class="row" style="gap:6px">
          <strong>图 ${idx} · ${escapeHtml(refJobTitle(job))}</strong>
          ${job.angle_label ? `<span class="tag ai">${escapeHtml(job.angle_label)}</span>` : ''}
        </div>
        <span class="tag ${busy ? 'ai' : localPath ? 'ok' : ''}">${busy ? '<span class="spinner"></span> 处理中' : localPath ? '已就绪' : '待生成'}</span>
      </div>
      ${
        busy
          ? `<div class="busy-box"><span class="spinner lg"></span>${sinceHtml(busy.text || '正在生成，一般 30 秒–2 分钟', busy.since)}</div>`
          : localPath
            ? `<img class="asset-img" src="${toFileUrl(localPath)}" alt="图 ${idx}" />`
            : '<div class="empty-box" style="padding:20px">点下面按钮生成，或者直接传本地图</div>'
      }
      ${
        job.rolled_character_summary || job.new_scene_summary || (Array.isArray(job.background_actors) && job.background_actors.length)
          ? `<div class="card-subtle" style="padding:8px 10px;font-size:12px;line-height:1.6">
              ${job.rolled_character_summary ? `<div><span class="muted">新人物：</span>${escapeHtml(job.rolled_character_summary)}</div>` : ''}
              ${job.new_scene_summary ? `<div><span class="muted">新环境：</span>${escapeHtml(job.new_scene_summary)}</div>` : ''}
              ${Array.isArray(job.background_actors) && job.background_actors.length ? `<div><span class="muted">背景路人：</span>${escapeHtml(job.background_actors.join(' / '))}</div>` : ''}
            </div>`
          : ''
      }
      <textarea rows="4" data-ref-prompt="${idx}" placeholder="描述这张图的内容..." ${busy ? 'disabled' : ''}></textarea>
      <div class="row">
        <button class="btn sm" data-gen-ref="${idx}" ${busy || locked ? 'disabled' : ''}>${busy ? '<span class="spinner"></span> 处理中' : `${localPath ? '重画这张' : '生成这张'}${resolveActiveModel('image', proj)?.provider.isOfficial ? ' · 约 2 积分' : ''}`}</button>
        ${proj.cloudTaskId ? `<button class="btn sm" data-reroll-ref="${idx}" ${busy || locked ? 'disabled' : ''} title="消耗 2 积分，由云端生成一套全新的人设/穿搭/实景提示词">重新设计人物与场景 · 2 积分</button>` : ''}
        <button class="btn sm" data-upload-ref="${idx}" ${busy || locked ? 'disabled' : ''}>传本地图</button>
        ${localPath && !busy ? `<button class="btn sm" data-open-ref="${idx}">在文件夹中显示</button>` : ''}
      </div>
    `;

    const ta = card.querySelector<HTMLTextAreaElement>(`[data-ref-prompt="${idx}"]`)!;
    ta.value = job.prompt || '';
    ta.addEventListener('change', () => {
      job.prompt = ta.value;
      void saveProject(proj).then(() => showToast('描述已保存'));
    });

    card.querySelector<HTMLButtonElement>(`[data-gen-ref="${idx}"]`)!.addEventListener('click', () => {
      if (!guardManual(proj) || !requireLogin()) return;
      void trackManual(proj, `生成图 ${idx}`, async () => {
        projectStatus(proj, `正在生成图 ${idx}…`, Date.now());
        try {
          await generateRefForProject(proj, job);
          projectStatus(proj, `图 ${idx} 已生成`);
          showToast(`图 ${idx} 生成成功`);
        } catch (err) {
          const msg = cleanErr(err);
          projectStatus(proj, `图 ${idx} 生成失败：${msg}`);
          showToast(msg, 'error');
        }
      });
    });

    card.querySelector<HTMLButtonElement>(`[data-reroll-ref="${idx}"]`)?.addEventListener('click', () => {
      if (!guardManual(proj) || !requireLogin() || !proj.cloudTaskId) return;
      const busyKey = `${proj.jobId}|${idx}`;
      void trackManual(proj, `重新设计图 ${idx} 人设与环境`, async () => {
        refBusy.set(busyKey, { text: '正在重新设计人物与场景…', since: Date.now() });
        refreshStepIfShowing(proj, 2);
        projectStatus(proj, `正在为图 ${idx} 重新设计人物与场景…`, Date.now());
        try {
          const res = (await window.tkApi.cloud.rerollRef({
            taskId: proj.cloudTaskId,
            refIndex: idx,
            previousCharacter: job.rolled_character_summary || '',
            previousScene: job.new_scene_summary || '',
            userHint: '',
          })) as {
            ok?: boolean;
            job?: Partial<StoredRefJob>;
            credits_charged?: number;
          };
          if (res?.job) {
            if (typeof res.job.prompt === 'string' && res.job.prompt.trim()) job.prompt = res.job.prompt;
            if (res.job.rolled_character_summary !== undefined) {
              job.rolled_character_summary = res.job.rolled_character_summary;
            }
            if (res.job.new_scene_summary !== undefined) {
              job.new_scene_summary = res.job.new_scene_summary;
            }
            if (Array.isArray(res.job.background_actors)) {
              job.background_actors = res.job.background_actors;
            }
            // 同步写回 cloudOutput.ref_jobs，便于重编译与持久化一致
            if (proj.cloudOutput && Array.isArray(proj.cloudOutput.ref_jobs)) {
              const outJobs = proj.cloudOutput.ref_jobs as Array<Record<string, unknown>>;
              const found = outJobs.find((rj, jIdx) => Number(rj.index || jIdx + 1) === idx);
              if (found) Object.assign(found, res.job);
            }
            await saveProject(proj);
            await getCompiledForProject(proj, true);
            refreshCreditsSoon();
            projectStatus(proj, `图 ${idx} 已换新人设/环境，点「${localPath ? '重画这张' : '生成这张'}」出新图`);
            showToast(`图 ${idx} 已重新设计人物与场景（请点「${localPath ? '重画这张' : '生成这张'}」重新出图）`);
          }
        } catch (err) {
          const msg = cleanErr(err);
          projectStatus(proj, `重新设计失败：${msg}`);
          showToast(msg, 'error');
        } finally {
          refBusy.delete(busyKey);
          refreshStepIfShowing(proj, 2);
        }
      });
    });

    card.querySelector<HTMLButtonElement>(`[data-upload-ref="${idx}"]`)!.addEventListener('click', async () => {
      const picked = (await window.tkApi.pickImages()) as string[];
      if (!picked?.length) return;
      proj.localRefFiles[idx] = picked[0];
      delete proj.refOssKeys[idx];
      if (proj.refJobs.every((j) => Boolean(proj.localRefFiles[j.index]))) markStepDone(proj, 2);
      await saveProject(proj);
      renderStep2();
      showToast(`已替换图 ${idx}`);
    });

    card.querySelector<HTMLButtonElement>(`[data-open-ref="${idx}"]`)?.addEventListener('click', () => {
      if (localPath) void revealFile(localPath);
    });

    grid.appendChild(card);
  }
  syncWorkspaceLocks();
}

$('genAllRefsBtn').addEventListener('click', (e) => {
  const proj = activeProject;
  if (!guardManual(proj) || !requireLogin() || !proj.refJobs.length) return;
  const missing = proj.refJobs.filter((j) => !proj.localRefFiles[j.index]);
  if (!missing.length) {
    showToast('图都已经生成好了，要重画单张请点卡片上的「重画这张」');
    return;
  }
  const btn = e.currentTarget as HTMLButtonElement;
  void runAction(btn, `生成中 0/${missing.length}`, () =>
    trackManual(proj, '生成参考图', async () => {
      await runReferenceBatch(
        missing, proj.localRefFiles,
        (job, canSubmit) => generateRefForProject(proj, job, canSubmit),
        (done, total) => {
          if (btn.isConnected) btn.innerHTML = `<span class="spinner"></span> 已完成 ${done}/${total}`;
          projectStatus(proj, `参考图已完成 ${done}/${total}`, Date.now());
        },
        undefined, proj.serialRefs ? 1 : 2,
      );
      projectStatus(proj, '全部参考图已就绪，可以进入第 3 步');
    }),
  '全部参考图已生成');
});

// ---------------- 第 3 步：分镜与视频 ----------------
function getSegCompiledPrompt(seg: CompiledSegment, fmt: string): string {
  return seg.prompts[fmt] || seg.prompts.minimax_h3 || Object.values(seg.prompts)[0] || '';
}

function getSegPromptText(proj: ProjectRecord, seg: CompiledSegment, fmt: string): string {
  const custom = proj.customPrompts?.[seg.index];
  if (typeof custom === 'string' && custom.trim().length > 0) return custom;
  return getSegCompiledPrompt(seg, fmt);
}

function segHasExpectedSpeech(seg: CompiledSegment, promptText: string): boolean {
  if (/<d>[\s\S]*?<\/d>/.test(promptText)) return true;
  if (/口播\{|画外音\{|\[对白:|\[画外音:/.test(promptText)) return true;
  const h3 = seg.prompts?.minimax_h3 || '';
  return /<d>[\s\S]*?<\/d>/.test(h3);
}

function collectPrecheckForSeg(
  compiled: CompiledResult,
  seg: CompiledSegment,
): { errors: PrecheckIssueItem[]; warnings: PrecheckIssueItem[] } {
  const errors: PrecheckIssueItem[] = [...(seg.precheck?.errors || [])];
  const warnings: PrecheckIssueItem[] = [...(seg.precheck?.warnings || [])];
  const pack = compiled.pack_precheck;
  if (pack) {
    for (const e of pack.errors || []) {
      if (e.segment_index === undefined || e.segment_index === seg.index) {
        if (!errors.some((x) => x.code === e.code && x.detail === e.detail)) errors.push(e);
      }
    }
    for (const w of pack.warnings || []) {
      if (w.segment_index === undefined || w.segment_index === seg.index) {
        if (!warnings.some((x) => x.code === w.code && x.detail === w.detail)) warnings.push(w);
      }
    }
  }
  return { errors, warnings };
}

function confirmPrecheckIfErrors(compiled: CompiledResult, targetSegs: CompiledSegment[]): boolean {
  const errLines: string[] = [];
  for (const s of targetSegs) {
    const { errors } = collectPrecheckForSeg(compiled, s);
    for (const e of errors) {
      errLines.push(`· 第 ${s.index} 段 [${e.code}] ${e.detail}`);
    }
  }
  if (!errLines.length) return true;
  return window.confirm(
    `预检发现 ${errLines.length} 条高危错误，直接生成可能导致画面异常或白闪帧：\n\n` +
      `${errLines.slice(0, 8).join('\n')}${errLines.length > 8 ? '\n…' : ''}\n\n` +
      `建议先点「取消」修正后再生成；确认仍要强行生成请点「确定」。`,
  );
}

function mutatePackSegment(
  proj: ProjectRecord,
  segIndex: number,
  mutator: (rawSeg: Record<string, unknown>) => void,
): boolean {
  const bundle = proj.cloudOutput?.storyboard_bundle as { segments?: Array<Record<string, unknown>> } | undefined;
  if (!bundle || !Array.isArray(bundle.segments)) return false;
  const rawSeg =
    bundle.segments.find((s, i) => Number(s.segment_index ?? s.index ?? i + 1) === segIndex) ||
    bundle.segments[segIndex - 1];
  if (!rawSeg) return false;
  mutator(rawSeg);
  return true;
}

function getOrderedRefsForSeg(proj: ProjectRecord, seg: CompiledSegment): { paths: string[]; ossKeys: string[] } {
  // 严格按分镜 refs 顺序取图：缺任何一张都拦住，绝不跳过（否则 <Picture N> 错位），
  // 也绝不退回原片首帧（那等于用原片旧人物生成）。
  const indices = seg.refs || [];
  if (!indices.length) throw new Error(`第 ${seg.index} 段没有绑定参考图，请重新分析`);
  const missing = indices.filter((idx) => !proj.localRefFiles[idx]);
  if (missing.length) {
    throw new Error(`第 ${seg.index} 段需要的图 ${missing.join('、')} 还没生成，请先在第 2 步生成`);
  }
  return {
    paths: indices.map((idx) => proj.localRefFiles[idx]),
    ossKeys: indices.map((idx) => proj.refOssKeys?.[idx] || ''),
  };
}

async function runL0QcForSegment(
  proj: ProjectRecord,
  seg: CompiledSegment,
  videoPath: string,
  promptText: string,
): Promise<L0QcResult | null> {
  if (!videoPath) throw new Error('没有可检查的视频');
  try {
    const targetAspect = resolveTargetVideoAspect(proj);
    const qc = (await window.tkApi.media.l0qc({
      videoPath,
      opts: {
        expectedDuration: seg.duration,
        expectedAspect: targetAspect.aspectRatio,
        expectSpeech: segHasExpectedSpeech(seg, promptText),
      },
    })) as L0QcResult;
    if (!qc?.metrics || !['pass', 'warn', 'fail'].includes(qc.level)) throw new Error('未取得检查结果');
    if (!proj.l0QcBySeg) proj.l0QcBySeg = {};
    proj.l0QcBySeg[seg.index] = qc;
    return qc;
  } catch (error) {
    if (proj.l0QcBySeg) delete proj.l0QcBySeg[seg.index];
    throw new Error('视频检查失败，' + cleanErr(error));
  }
}

function assertSafeSegment(seg: CompiledSegment, prompt: string): void {
  const error = seg.precheck?.errors.find(e => e.code === 'SPEECH_OVERFLOW' || e.code === 'SYNTAX_UNRESOLVED_PLACEHOLDER');
  if (error) throw new Error(`第 ${seg.index} 段：${error.detail}`);
  if (prompt.includes('subject_definitions:') && /(?<![A-Za-z0-9_])(?:char|prod|scene|prop|obj|person|product)_[A-Za-z0-9_]+/i.test(prompt.replace(/<d>[\s\S]*?<\/d>/g, ''))) {
    throw new Error(`第 ${seg.index} 段存在未替换的主体编号`);
  }
}

async function generateSegmentVideoForProject(proj: ProjectRecord, seg: CompiledSegment, promptText: string): Promise<void> {
  assertSafeSegment(seg, promptText);
  const busyKey = `${proj.jobId}|${seg.index}`;
  segBusy.set(busyKey, { text: '正在生成视频', since: Date.now() });
  refreshStepIfShowing(proj, 3);
  const reqKey = `seg${seg.index}`;
  try {
    const { paths, ossKeys } = getOrderedRefsForSeg(proj, seg);
    const targetAspect = resolveTargetVideoAspect(proj);
    let res: { localPath: string; sizeBytes: number };
    const isOfficialVid = Boolean(resolveActiveModel('video', proj)?.provider.isOfficial ?? true);
    try {
      const runVid = () =>
        window.tkApi.providers.generateVideo({
          modelKey: proj.videoModelKey,
          prompt: promptText,
          duration: seg.duration,
          aspectRatio: targetAspect.aspectRatio || '9:16',
          refImagePaths: paths,
          refOssKeys: ossKeys,
          workDir: proj.workDir,
          filename: `seg_${String(seg.index).padStart(2, '0')}_${Date.now().toString(36)}.mp4`,
          requestId: mediaRequestId(proj, reqKey),
        }) as Promise<{ localPath: string; sizeBytes: number }>;
      res = isOfficialVid ? await officialMediaSemaphore.run(runVid) : await runVid();
    } catch (err) {
      if (!shouldKeepRequestId(cleanErr(err))) {
        bumpMediaRequest(proj, reqKey);
        await saveProject(proj).catch(() => undefined);
      }
      throw err;
    }
    bumpMediaRequest(proj, reqKey);

    proj.generatedSegVideos[seg.index] = res.localPath;
    if (proj.awaitingReview) { proj.awaitingReview = false; proj.refsApprovedForVideo = true; proj.status = 'draft'; }
    proj.segVideoVersions[seg.index] = [...(proj.segVideoVersions[seg.index] || []), res.localPath];
    if (proj.finalVideoPath) {
      proj.finalVideoPath = '';
      proj.completedSteps = proj.completedSteps.filter((s) => s !== 4 && s !== 5);
      if (!isJobQueuedOrRunning(proj.jobId)) proj.status = 'draft';
    }

    // 保存后自动运行本地纯 FFmpeg L0 确定性硬质检（0 成本、无大模型）
    segBusy.set(busyKey, { text: '正在本地检查视频…', since: Date.now() });
    refreshStepIfShowing(proj, 3);
    await runL0QcForSegment(proj, seg, res.localPath, promptText).catch(err => {
      showToast(`「${proj.title}」第 ${seg.index} 段已保存，${cleanErr(err)}`, 'error');
    });

    const segCount = compiledCache.get(proj.jobId)?.segments.length || 1;
    if (Object.keys(proj.generatedSegVideos).length >= segCount) {
      markStepDone(proj, 3);
      proj.currentStep = Math.max(proj.currentStep, 4);
    }
    await saveProject(proj);
    refreshCreditsSoon();
  } finally {
    segBusy.delete(busyKey);
    refreshStepIfShowing(proj, 3);
  }
}

function renderL0QcBoxHtml(qc: L0QcResult | undefined, locked: boolean, busy: boolean): string {
  if (!qc) {
    return `
      <div class="l0-qc-box">
        <div class="row-between">
          <span class="tag">尚未检查</span>
          <button class="btn sm" id="recheckL0QcBtn" ${busy || locked ? 'disabled' : ''}>检查视频</button>
        </div>
      </div>`;
  }
  const badgeCls = qc.level === 'fail' ? 'err' : qc.level === 'warn' ? 'warn' : 'ok';
  const badgeText = qc.level === 'fail' ? '✕ 发现异常' : qc.level === 'warn' ? '! 需要注意' : '✓ 检查通过';
  const m = qc.metrics;
  const volText = m.meanVolumeDb !== null && m.meanVolumeDb !== undefined ? `${m.meanVolumeDb.toFixed(1)} dB` : '无音轨';
  const tooltip = qc.issues.length ? qc.issues.map((i) => `[${i.code}] ${i.message}`).join('\n') : '视频质量检查通过';

  return `
    <div class="l0-qc-box level-${qc.level}">
      <div class="row-between">
        <div class="row" style="gap:6px">
          <span class="tag ${badgeCls}" title="${escapeHtml(tooltip)}">${badgeText}</span>
          <span class="muted">${qc.issues.length ? `${qc.issues.length} 项问题` : '音画/时长/闪帧检测全部通过'}</span>
        </div>
        <div class="row" style="gap:6px">
          <button class="btn sm" id="recheckL0QcBtn" ${busy || locked ? 'disabled' : ''}>↻ 重测</button>
          <button class="btn sm ${qc.level === 'fail' ? 'danger' : qc.level === 'warn' ? 'ai' : ''}" id="qcReshootSegBtn" ${busy || locked ? 'disabled' : ''}>重新生成</button>
        </div>
      </div>
      <details ${qc.level !== 'pass' ? 'open' : ''} class="mt-8">
        <summary class="muted" style="cursor:pointer;user-select:none">展开 检查指标与问题明细</summary>
        <div class="l0-qc-metrics">
          <span>时长 ${m.duration.toFixed(1)}s</span>
          <span>${m.width}×${m.height}</span>
          <span>${m.fps} fps</span>
          <span>音频 ${m.hasAudio ? volText : '无'}</span>
          <span>白闪帧 ${m.whiteFlashCount}</span>
          <span>纯黑帧 ${m.blackFrameCount}</span>
        </div>
        ${
          qc.issues.length
            ? `<div class="l0-qc-issues">${qc.issues
                .map(
                  (it) =>
                    `<div style="color:${it.level === 'fail' ? '#fca5a5' : '#fcd34d'}">${it.level === 'fail' ? '✕' : '⚠'} [${escapeHtml(it.code)}] ${escapeHtml(it.message)}</div>`,
                )
                .join('')}</div>`
            : '<div class="muted mt-8">未发现异常或告警项</div>'
        }
      </details>
    </div>`;
}

const previewTimes = new Map<string, number>();
function renderStep3(): void {
  const pillsEl = $('step3SegPills');
  const ws = $('step3SegWorkspace');
  const badge = $('precheckBadge');
  const aspectSel = $('step3VideoAspectSelect') as HTMLSelectElement;
  const compiled = activeCompiledNow();
  const remaining = compiled?.segments.filter(seg => !activeProject?.generatedSegVideos[seg.index]).length || 0;
  $('genAllVideosBtn').hidden = !remaining;
  $('genAllVideosBtn').textContent = `生成剩余 ${remaining} 段` + (activeProject && resolveActiveModel('video', activeProject)?.provider.isOfficial ? ` · 约 ${remaining * 15} 积分` : '');

  if (activeProject) {
    aspectSel.value = activeProject.videoAspectOverride || 'follow';
  }

  if (!activeProject || !compiled || !compiled.segments.length) {
    pillsEl.innerHTML = '';
    badge.hidden = true;
    ws.innerHTML = '<div class="empty-box">先完成第 1 步原片分析，这里会自动拆好每段分镜和提示词</div>';
    syncWorkspaceLocks();
    return;
  }
  const proj = activeProject;
  const locked = isJobBusy(proj.jobId);

  const totalErrs = compiled.segments.reduce((n, s) => n + collectPrecheckForSeg(compiled, s).errors.length, 0);
  const totalWarns = compiled.segments.reduce((n, s) => n + collectPrecheckForSeg(compiled, s).warnings.length, 0);
  badge.hidden = false;
  if (totalErrs > 0) {
    badge.textContent = `生成前检查 · ${totalErrs} 错误${totalWarns ? ` / ${totalWarns} 警告` : ''}`;
    badge.className = 'tag err';
  } else if (totalWarns > 0) {
    badge.textContent = `预检提醒 · ${totalWarns} 条`;
    badge.className = 'tag warn';
  } else {
    badge.textContent = '检查通过 ✓';
    badge.className = 'tag ok';
  }

  pillsEl.innerHTML = compiled.segments
    .map((s) => {
      const done = Boolean(proj.generatedSegVideos[s.index]);
      const busy = segBusy.has(`${proj.jobId}|${s.index}`);
      const qc = proj.l0QcBySeg?.[s.index];
      const dotHtml = qc ? `<span class="l0-qc-dot ${qc.level}" title="视频检查：${qc.level}"></span>` : '';
      return `<button class="seg-pill ${s.index === activeSegIndex ? 'is-active' : ''}" data-seg-pill="${s.index}">${busy ? '<span class="spinner"></span> ' : ''}第 ${s.index} 段 (${s.duration}秒)${done && !busy ? ' ✓' : ''}${dotHtml}</button>`;
    })
    .join('');
  pillsEl.querySelectorAll<HTMLButtonElement>('[data-seg-pill]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeSegIndex = Number(btn.dataset.segPill);
      renderStep3();
    });
  });

  const seg = compiled.segments.find((s) => s.index === activeSegIndex) || compiled.segments[0];
  const fmt = ($('modelFormatSelect') as HTMLSelectElement).value || 'minimax_h3';
  const compiledText = getSegCompiledPrompt(seg, fmt);
  const promptText = getSegPromptText(proj, seg, fmt);
  const isCustomPrompt = Boolean(proj.customPrompts?.[seg.index]?.trim());
  const historyList = proj.promptHistory?.[seg.index] || [];
  const currentVid = proj.generatedSegVideos[seg.index] || '';
  const versions = proj.segVideoVersions[seg.index] || (currentVid ? [currentVid] : []);
  const busy = segBusy.get(`${proj.jobId}|${seg.index}`);
  const segQc = proj.l0QcBySeg?.[seg.index];
  const targetAspect = resolveTargetVideoAspect(proj);
  const { errors: segErrors, warnings: segWarnings } = collectPrecheckForSeg(compiled, seg);

  const boundSet = new Set(seg.refs || []);
  const allRefJobs = proj.refJobs.length
    ? proj.refJobs
    : (seg.refs || [1]).map((idx) => ({ index: idx, role: idx === 1 ? 'first_frame_scene' : 'ref' }));

  const boundRefInfos: RefVisualInfo[] = (seg.refs || []).map((rIdx, i) => {
    const rj = allRefJobs.find((x) => Number(x.index || 1) === rIdx) as StoredRefJob | undefined;
    const localPath = proj.localRefFiles[rIdx] || '';
    return {
      picNum: i + 1,
      refIndex: rIdx,
      role: String(rj?.role || (rIdx === 1 ? 'first_frame_scene' : 'ref')),
      mode: String(rj?.mode || ''),
      label: roleToShortLabel(String(rj?.role || ''), String(rj?.mode || ''), rj?.angle_label, rIdx),
      imgUrl: localPath ? toFileUrl(localPath) : '',
      hasFile: Boolean(localPath),
    };
  });
  const subjectCatalog = parseSubjectCatalog(promptText, boundRefInfos);
  const cleanModel = buildCleanStoryboardModel({
    segIndex: seg.index,
    durationSec: seg.duration,
    sourceStart: seg.source_start,
    sourceEnd: seg.source_end,
    aspectRatio: targetAspect.aspectRatio,
    h3Text: promptText,
    refs: boundRefInfos,
    subjects: subjectCatalog,
  });

  const refToggleHtml = allRefJobs
    .map((rj) => {
      const rIdx = Number(rj.index || 1);
      const isBound = boundSet.has(rIdx);
      const localPath = proj.localRefFiles[rIdx] || '';
      const hasFile = Boolean(localPath);
      const cls = isBound ? (hasFile ? 'is-bound' : 'is-bound is-missing') : 'is-unbound';
      const shortRole = roleToShortLabel(
        String(rj.role || ''),
        String((rj as StoredRefJob).mode || ''),
        (rj as StoredRefJob).angle_label,
        rIdx,
      );
      const inner = hasFile
        ? `<img src="${toFileUrl(localPath)}" alt="" />`
        : `<span class="ref-sq-fallback">图${rIdx}</span>`;
      return `<button type="button" class="ref-sq-btn ${cls}" data-toggle-ref="${rIdx}" ${busy || locked ? 'disabled' : ''} title="图 ${rIdx} · ${escapeHtml(shortRole)}（${isBound ? '已绑定，点击取消' : '未绑定，点击添加'}）">${inner}<span class="ref-sq-idx">${rIdx}</span></button>`;
    })
    .join('');

  const cleanShotsHtml = cleanModel.shots.length
    ? cleanModel.shots
        .map(
          (sh) => `
          <div class="clean-sb-line">
            <span class="clean-sb-num">${sh.shotNum}.</span>
            <div class="clean-sb-line-body">
              <span class="clean-sb-time">${escapeHtml(sh.timeLabel)}</span>
              <span class="clean-sb-sep">|</span>
              <span class="clean-sb-visual">${sh.html}</span>
            </div>
          </div>`,
        )
        .join('')
    : '<div class="muted" style="padding:12px 4px">当前片段暂无可展示的分镜内容</div>';

  const cleanViewHtml = `
    <div class="clean-sb-view" id="segCleanStoryboardView">
      <div class="clean-sb-list">${cleanShotsHtml}</div>
      ${cleanModel.soundscapeHtml ? `<div class="clean-sb-sound"><span class="clean-sb-sound-lbl">声音</span><span>${cleanModel.soundscapeHtml}</span></div>` : ''}
    </div>`;

  const h3RichHtml = renderH3PromptRichHtml(promptText, boundRefInfos, subjectCatalog);

  const historyOptions = (historyList: PromptHistoryEntry[]) => historyList.length
    ? historyList
        .map((h, i) => {
          const srcLbl = h.source === 'ai' ? 'AI 改写' : h.source === 'manual' ? '手动修改' : '编译';
          const hhmm = (h.ts || '').slice(11, 19) || '';
          const note = h.note ? ` · ${h.note.slice(0, 14)}` : '';
          return `<option value="${i}">v${historyList.length - i} · ${srcLbl}${hhmm ? ` ${hhmm}` : ''}${escapeHtml(note)}</option>`;
        })
        .join('')
    : '<option value="">暂无历史版本</option>';

  const precheckHtml =
    (segErrors.length
      ? `<div class="precheck-panel is-err"><strong>✕ 预检错误（${segErrors.length}）</strong>${segErrors
          .map((e) => `<div>· [${escapeHtml(e.code)}] ${escapeHtml(e.detail)}</div>`)
          .join('')}</div>`
      : '') +
    (segWarnings.length
      ? `<div class="precheck-panel is-warn"><strong>⚠ 预检警告（${segWarnings.length}）</strong>${segWarnings
          .map((w) => `<div>· [${escapeHtml(w.code)}] ${escapeHtml(w.detail)}</div>`)
          .join('')}</div>`
      : '');

  const oldVideo = ws.querySelector('video');
  if (oldVideo?.src) { previewTimes.set(oldVideo.src, oldVideo.currentTime); oldVideo.pause(); }
  ws.innerHTML = `
    <div class="split-even">
      <div class="card studio-prompt-card">
        <div class="studio-top-bar">
          <div class="studio-ref-strip">${refToggleHtml}</div>
          <div class="studio-action-bar">
            <button type="button" class="studio-pill-btn ${step3PromptViewMode === 'clean' ? 'is-active' : ''}" data-step3-view="clean">纯净分镜</button>
            <button type="button" class="studio-pill-btn ${step3PromptViewMode === 'h3' ? 'is-active' : ''}" data-step3-view="h3">H3 提示词</button>
            <button type="button" class="studio-pill-btn ${step3HistoryOpen ? 'is-active' : ''}" id="toggleHistoryBarBtn">历史 (${historyList.length})</button>
            <button type="button" class="studio-pill-btn" id="copySegPromptBtn">复制</button>
          </div>
        </div>

        ${precheckHtml}

        <div class="prompt-history-bar" id="step3HistoryDrawer" ${step3HistoryOpen ? '' : 'hidden'}>
          <div class="row" style="gap:6px;flex-wrap:wrap">
            <label class="row muted" style="gap:4px;font-size:12px">
              <span>时长</span>
              <input type="number" id="segDurationInput" min="4" max="15" step="1" value="${seg.duration}" style="width:52px;padding:3px 6px" ${busy || locked ? 'disabled' : ''} />
              <span>秒</span>
            </label>
            <select id="promptHistorySelect" style="max-width:210px;padding:4px 8px;font-size:11px" ${historyList.length ? '' : 'disabled'}>
              ${historyOptions(historyList)}
            </select>
            <button class="btn sm" id="rollbackPromptBtn" ${historyList.length < 2 || busy ? 'disabled' : ''}>↶ 回退</button>
            <button class="btn sm" id="resetCompiledPromptBtn" ${isCustomPrompt ? '' : 'hidden'} ${busy ? 'disabled' : ''}>恢复初始</button>
          </div>
          <span class="muted" style="font-size:11px"><span id="promptSaved">${escapeHtml(targetAspect.aspectRatio)} · 自动保存</span></span>
        </div>

        <div class="studio-body-row mt-8">
          <div class="studio-seg-badge" title="第 ${seg.index} 段 · ${seg.source_start}s–${seg.source_end}s（${seg.duration}秒）">S${seg.index}</div>
          <div class="studio-body-main">
            ${
              step3PromptViewMode === 'h3'
                ? `<div class="prompt-box prompt-rich-editor ${busy ? 'is-disabled' : ''}" id="segPromptEditor" contenteditable="${busy ? 'false' : 'true'}" spellcheck="false" role="textbox" aria-multiline="true" aria-label="H3 提示词编辑器"></div>`
                : cleanViewHtml
            }
          </div>
        </div>

        <div class="ai-adjust-bar">
          <div class="row" style="gap:6px">
            <input type="text" id="aiAdjustInstruction" placeholder="改写要求，例如突出产品特写" style="flex:1;min-width:180px" ${busy || locked ? 'disabled' : ''} />
            <select id="aiAdjustLangSelect" style="max-width:140px" ${busy || locked ? 'disabled' : ''}>
              <option value="">保留原语言</option>
              <option value="English">英语</option>
              <option value="Spanish">西班牙语</option>
              <option value="Portuguese">葡萄牙语</option>
              <option value="German">德语</option>
              <option value="French">法语</option>
              <option value="Japanese">日语</option>
              <option value="Korean">韩语</option>
              <option value="Chinese">中文</option>
            </select>
            <button class="btn sm ai" id="aiAdjustPromptBtn" ${busy || locked || !proj.cloudTaskId ? 'disabled' : ''} title="消耗 2 积分微调本段提示词或一键转换语言">AI 改写 · 2 积分</button>
          </div>
        </div>

        <div class="row-between mt-12">
          <select id="step3ExecModelSelect" style="max-width:260px"></select>
          <button class="btn ai" id="genCurrentSegBtn" ${busy || locked ? 'disabled' : ''}>${
            busy ? '<span class="spinner"></span> 生成中' : `${currentVid ? '重新生成本段' : '生成本段视频'}${resolveActiveModel('video', proj)?.provider.isOfficial ? ' · 约 15 积分' : ''}`
          }</button>
        </div>
        <div class="muted mt-8" id="step3SegStatus">${busy ? sinceHtml(busy.text || '正在生成视频，一般 2–6 分钟', busy.since) : ''}</div>
      </div>

      <div class="card">
        <div class="row-between">
          <strong>本段预览</strong>
          <div class="row">
            ${
              versions.length > 1
                ? versions
                    .map((vp, i) => `<button class="btn sm ${vp === currentVid ? 'white' : ''}" data-pick-ver="${i}" ${locked ? 'disabled' : ''}>第 ${i + 1} 版</button>`)
                    .join('')
                : ''
            }
          </div>
        </div>
        ${
          busy
            ? `<div class="busy-box mt-12" style="min-height:300px"><span class="spinner lg"></span>${sinceHtml(busy.text || '视频生成中', busy.since)}</div>`
            : currentVid
              ? `<video class="video-box mt-12" src="${toFileUrl(currentVid)}" controls playsinline></video>
                 ${renderL0QcBoxHtml(segQc, locked, Boolean(busy))}
                 <div class="row mt-12">
                   <button class="btn sm" id="openSegFileBtn">在文件夹中显示</button>
                   <button class="btn sm" id="jumpStep4CmpBtn">和原片对比</button>
                 </div>`
              : '<div class="empty-box mt-12" style="padding:48px 20px">生成后可在这里预览、检查视频质量和切换版本。</div>'
        }
      </div>
    </div>
  `;

  const draftKey = `${proj.jobId}|${seg.index}`;
  const instructionInput = document.getElementById('aiAdjustInstruction') as HTMLInputElement | null;
  const langInput = document.getElementById('aiAdjustLangSelect') as HTMLSelectElement | null;
  if (instructionInput && langInput) {
    const draft = adjustDrafts.get(draftKey);
    instructionInput.value = draft?.instruction || '';
    langInput.value = draft?.lang || '';
    const remember = () => adjustDrafts.set(draftKey, { instruction: instructionInput.value, lang: langInput.value });
    instructionInput.oninput = langInput.onchange = remember;
  }
  const preview = ws.querySelector('video');
  if (preview) preview.currentTime = previewTimes.get(preview.src) || 0;
  // 若本段尚无历史记录，自动写入编译基线版，方便首次手动修改后立即支持回退
  if (!proj.promptHistory?.[seg.index]?.length && compiledText.trim()) {
    pushPromptHistory(proj, seg.index, 'compile', compiledText, '初始版本');
    void saveProject(proj);
  }

  let livePromptText = promptText;
  let editorDirty = false;
  const richEditor = document.getElementById('segPromptEditor') as HTMLDivElement | null;
  const getCurrentH3Prompt = (): string => {
    if (editorDirty && richEditor && richEditor.isConnected) {
      livePromptText = serializePromptEditor(richEditor);
    }
    return livePromptText;
  };

  // 视图切换：纯净分镜 <-> H3 图卡富文本提示词
  ws.querySelectorAll<HTMLButtonElement>('[data-step3-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.step3View === 'h3' ? 'h3' : 'clean';
      if (next === step3PromptViewMode) return;
      if (editorDirty && richEditor && richEditor.isConnected) {
        const cur = serializePromptEditor(richEditor);
        if (cur.trim() && cur !== promptText) {
          if (!proj.customPrompts) proj.customPrompts = {};
          proj.customPrompts[seg.index] = cur;
          void saveProject(proj);
        }
      }
      step3PromptViewMode = next;
      renderStep3();
    });
  });

  document.getElementById('toggleHistoryBarBtn')?.addEventListener('click', () => {
    step3HistoryOpen = !step3HistoryOpen;
    const drawer = document.getElementById('step3HistoryDrawer');
    const btn = document.getElementById('toggleHistoryBarBtn');
    if (drawer) drawer.hidden = !step3HistoryOpen;
    if (btn) btn.classList.toggle('is-active', step3HistoryOpen);
  });

  if (richEditor) {
    richEditor.innerHTML = h3RichHtml;
    let lastCommittedText = promptText;

    richEditor.addEventListener('paste', (ev) => {
      ev.preventDefault();
      const plain = ev.clipboardData?.getData('text/plain') || '';
      if (plain) document.execCommand('insertText', false, plain);
    });

    richEditor.addEventListener('input', () => {
      editorDirty = true;
      const val = serializePromptEditor(richEditor);
      livePromptText = val;
      if (!proj.customPrompts) proj.customPrompts = {};
      proj.customPrompts[seg.index] = val;
      const savedEl = document.getElementById('promptSaved');
      if (savedEl) savedEl.textContent = '正在保存…';
      if (promptSaveDebounceTimer) window.clearTimeout(promptSaveDebounceTimer);
      promptSaveDebounceTimer = window.setTimeout(() => {
        promptSaveDebounceTimer = null;
        void saveProject(proj).then(() => {
          const el = document.getElementById('promptSaved');
          if (richEditor.isConnected && !promptSaveDebounceTimer && el) el.textContent = '已保存';
        }).catch(() => showToast('提示词保存失败，请检查磁盘空间', 'error'));
      }, 450);
    });

    richEditor.addEventListener('blur', () => {
      if (!editorDirty) return;
      const val = serializePromptEditor(richEditor);
      livePromptText = val;
      if (val === lastCommittedText) return;
      lastCommittedText = val;
      if (!proj.customPrompts) proj.customPrompts = {};
      proj.customPrompts[seg.index] = val;
      pushPromptHistory(proj, seg.index, 'manual', val, '手动编辑');
      if (promptSaveDebounceTimer) window.clearTimeout(promptSaveDebounceTimer);
      promptSaveDebounceTimer = null;
      // Re-render inline chips cleanly on blur so newly typed <Picture N> / <Subject N> turn into image chips
      const nextSubjects = parseSubjectCatalog(val, boundRefInfos);
      richEditor.innerHTML = renderH3PromptRichHtml(val, boundRefInfos, nextSubjects);
      void saveProject(proj).then(() => {
        if (!richEditor.isConnected) return;
        const history = proj.promptHistory?.[seg.index] || [];
        const histSel = document.getElementById('promptHistorySelect') as HTMLSelectElement | null;
        if (histSel) {
          histSel.innerHTML = historyOptions(history);
          histSel.disabled = !history.length;
        }
        const rbBtn = document.getElementById('rollbackPromptBtn') as HTMLButtonElement | null;
        if (rbBtn) rbBtn.disabled = history.length < 2;
        const rstBtn = document.getElementById('resetCompiledPromptBtn');
        if (rstBtn) rstBtn.hidden = false;
        const savedEl = document.getElementById('promptSaved');
        if (savedEl) savedEl.textContent = '已保存';
      }).catch(() => showToast('提示词保存失败，请检查磁盘空间', 'error'));
    });
  }

  // 历史版本下拉切换
  document.getElementById('promptHistorySelect')?.addEventListener('change', (ev) => {
    const idxVal = Number((ev.target as HTMLSelectElement).value);
    const chosen = proj.promptHistory?.[seg.index]?.[idxVal];
    if (!chosen) return;
    if (!proj.customPrompts) proj.customPrompts = {};
    proj.customPrompts[seg.index] = chosen.prompt;
    void saveProject(proj).then(() => {
      renderStep3();
      showToast('已切换到选定历史版本');
    });
  });

  // 回退上一版
  document.getElementById('rollbackPromptBtn')?.addEventListener('click', () => {
    const list = proj.promptHistory?.[seg.index] || [];
    if (list.length < 2) return;
    const cur = getCurrentH3Prompt().trim();
    const prevEntry = list.find((h) => h.prompt.trim() !== cur) || list[1];
    if (!prevEntry) return;
    if (!proj.customPrompts) proj.customPrompts = {};
    proj.customPrompts[seg.index] = prevEntry.prompt;
    pushPromptHistory(proj, seg.index, 'manual', prevEntry.prompt, '回退历史版');
    void saveProject(proj).then(() => {
      renderStep3();
      showToast('已回退到上一版提示词');
    });
  });

  // 恢复初始提示词
  document.getElementById('resetCompiledPromptBtn')?.addEventListener('click', () => {
    const cur = getCurrentH3Prompt();
    if (cur.trim()) {
      pushPromptHistory(proj, seg.index, 'manual', cur, '恢复前备份');
    }
    if (proj.customPrompts) delete proj.customPrompts[seg.index];
    pushPromptHistory(proj, seg.index, 'compile', compiledText, '恢复初始提示词');
    void saveProject(proj).then(() => {
      renderStep3();
      showToast('已恢复为最新编译原文');
    });
  });

  // 手动修改单段时长（4–15s）
  document.getElementById('segDurationInput')?.addEventListener('change', async (ev) => {
    const inp = ev.target as HTMLInputElement;
    const nextDur = Math.max(4, Math.min(15, Math.round(Number(inp.value) || seg.duration)));
    inp.value = String(nextDur);
    if (nextDur === seg.duration) return;
    mutatePackSegment(proj, seg.index, (rawSeg) => {
      rawSeg.duration = nextDur;
      if ('duration_sec' in rawSeg) rawSeg.duration_sec = nextDur;
    });
    await saveProject(proj);
    await getCompiledForProject(proj, true);
    renderStep3();
    showToast(`第 ${seg.index} 段时长已调整为 ${nextDur} 秒并重新预检`);
  });

  // 勾选 / 取消绑定参考图编号
  ws.querySelectorAll<HTMLButtonElement>('[data-toggle-ref]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const rIdx = Number(btn.dataset.toggleRef);
      const nextRefs = new Set(seg.refs || []);
      if (nextRefs.has(rIdx)) {
        if (nextRefs.size <= 1) {
          showToast('每段至少保留 1 张参考图', 'error');
          return;
        }
        nextRefs.delete(rIdx);
      } else {
        if (nextRefs.size >= 9) {
          showToast('每段最多绑定 9 张参考图', 'error');
          return;
        }
        nextRefs.add(rIdx);
      }
      const ordered = [...nextRefs].sort((a, b) => a - b);
      mutatePackSegment(proj, seg.index, (rawSeg) => {
        rawSeg.refs = ordered;
      });
      await saveProject(proj);
      await getCompiledForProject(proj, true);
      renderStep3();
      showToast(`第 ${seg.index} 段参考图已更新为：图 ${ordered.join('、')}`);
    });
  });

  // AI 轻调 / 转换语言
  document.getElementById('aiAdjustPromptBtn')?.addEventListener('click', (ev) => {
    if (!guardManual(proj) || !requireLogin() || !proj.cloudTaskId) return;
    const instruction = (($('aiAdjustInstruction') as HTMLInputElement)?.value || '').trim();
    const targetLang = (($('aiAdjustLangSelect') as HTMLSelectElement)?.value || '').trim();
    if (!instruction && !targetLang) {
      showToast('请先输入微调指令，或选择要切换的目标语言', 'error');
      return;
    }
    adjustDrafts.set(draftKey, { instruction, lang: targetLang });
    const curPrompt = getCurrentH3Prompt();
    void runAction(ev.currentTarget as HTMLButtonElement, 'AI 改词中', () =>
      trackManual(proj, `AI 微调第 ${seg.index} 段提示词`, async () => {
        const res = (await window.tkApi.cloud.adjustPrompt({
          taskId: proj.cloudTaskId,
          segmentIndex: seg.index,
          currentPrompt: curPrompt,
          instruction,
          targetLanguage: targetLang,
          aspectRatio: targetAspect.aspectRatio,
        })) as { adjusted_prompt?: string; summary?: string };
        const adjusted = String(res?.adjusted_prompt || '').trim();
        if (!adjusted) throw new Error('云端未返回改写后的提示词');
        // 先保存旧版，再写入新版 AI 改词历史
        pushPromptHistory(proj, seg.index, isCustomPrompt ? 'manual' : 'compile', curPrompt, '改词前版本');
        if (!proj.customPrompts) proj.customPrompts = {};
        proj.customPrompts[seg.index] = adjusted;
        const note = res?.summary || (targetLang ? `切为 ${targetLang}` : instruction.slice(0, 18));
        pushPromptHistory(proj, seg.index, 'ai', adjusted, note);
        await saveProject(proj);
        refreshCreditsSoon();
        adjustDrafts.delete(draftKey);
        refreshStepIfShowing(proj, 3);
        showToast(res?.summary ? `AI 改词完成：${res.summary}` : 'AI 改词完成并已存入历史');
      }),
    );
  });

  const modelSel = $('step3ExecModelSelect') as HTMLSelectElement;
  populateModelDropdown(modelSel, 'video', '');
  if (proj.videoModelKey) modelSel.value = proj.videoModelKey;
  modelSel.addEventListener('change', () => {
    proj.videoModelKey = modelSel.value;
    ($('modelFormatSelect') as HTMLSelectElement).value = getActiveDialect(proj);
    void saveProject(proj).then(() => { renderStep3(); showToast('已更新当前项目的视频模型'); });
  });

  $('copySegPromptBtn').addEventListener('click', (ev) => {
    void runAction(ev.currentTarget as HTMLButtonElement, '复制中', async () => {
    if (step3PromptViewMode === 'clean') {
      await navigator.clipboard.writeText(cleanModel.plainText);
      showToast('纯净分镜提示词已复制');
    } else {
      await navigator.clipboard.writeText(getCurrentH3Prompt());
      showToast('H3 提示词已复制');
    }
    });
  });

  const triggerGenerateCurrentSeg = (): void => {
    if (!guardManual(proj) || !requireLogin()) return;
    if (!confirmPrecheckIfErrors(compiled, [seg])) return;
    const text = getCurrentH3Prompt();
    void trackManual(proj, `生成第 ${seg.index} 段视频`, async () => {
      projectStatus(proj, `正在生成第 ${seg.index} 段视频`, Date.now());
      try {
        await generateSegmentVideoForProject(proj, seg, text);
        const qc = proj.l0QcBySeg?.[seg.index];
        const qcMsg = qc
          ? qc.level === 'pass'
            ? '（视频检查通过 ✓）'
            : qc.level === 'warn'
              ? `（需要注意：${qc.issues[0]?.message || '请查看明细'}）`
              : `（发现异常：${qc.issues[0]?.message || '建议重拍'}）`
          : '（检查失败，请重测）';
        projectStatus(proj, `第 ${seg.index} 段视频已生成 ${qcMsg}`);
        showToast(`第 ${seg.index} 段已生成${qcMsg}`, !qc || qc.level === 'fail' ? 'error' : 'info');
      } catch (err) {
        const msg = cleanErr(err);
        projectStatus(proj, `第 ${seg.index} 段生成失败：${msg}`);
        showToast(msg, 'error');
      }
    });
  };

  $('genCurrentSegBtn').addEventListener('click', triggerGenerateCurrentSeg);
  document.getElementById('qcReshootSegBtn')?.addEventListener('click', triggerGenerateCurrentSeg);
  document.getElementById('recheckL0QcBtn')?.addEventListener('click', async (ev) => {
    if (!currentVid || !guardManual(proj)) return;
    await runAction(ev.currentTarget as HTMLButtonElement, '检测中', () =>
      trackManual(proj, '正在检查视频', async () => {
        try {
          await runL0QcForSegment(proj, seg, currentVid, getCurrentH3Prompt());
        } finally {
          await saveProject(proj);
        }
      }), '视频检查已更新');
  });

  ws.querySelectorAll<HTMLButtonElement>('[data-pick-ver]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const i = Number(btn.dataset.pickVer);
      if (!versions[i] || versions[i] === currentVid || !guardManual(proj)) return;
      await runAction(btn, '切换中', () => trackManual(proj, '正在检查所选版本', async () => {
        const oldQc = proj.l0QcBySeg?.[seg.index];
        try {
          await runL0QcForSegment(proj, seg, versions[i], getCurrentH3Prompt());
        } catch (err) {
          if (oldQc && proj.l0QcBySeg) proj.l0QcBySeg[seg.index] = oldQc;
          throw err;
        }
        proj.generatedSegVideos[seg.index] = versions[i];
        proj.finalVideoPath = '';
        proj.completedSteps = proj.completedSteps.filter(step => step < 4);
        if (proj.status === 'completed') proj.status = 'draft';
        await saveProject(proj);
      }), `已切换为第 ${i + 1} 版`);
    });
  });

  document.getElementById('openSegFileBtn')?.addEventListener('click', () => {
    if (currentVid) void revealFile(currentVid);
  });
  document.getElementById('jumpStep4CmpBtn')?.addEventListener('click', () => {
    switchPage('step4');
    if (currentVid) ($('cmpRightVideo') as HTMLVideoElement).src = toFileUrl(currentVid);
  });
  syncWorkspaceLocks();
}

$('modelFormatSelect').addEventListener('change', () => renderStep3());

$('step3VideoAspectSelect').addEventListener('change', async (e) => {
  if (!activeProject) return;
  const val = ((e.target as HTMLSelectElement).value as VideoAspectOverride) || 'follow';
  activeProject.videoAspectOverride = val;
  await saveProject(activeProject);
  await getCompiledForProject(activeProject, true);
  renderStep3();
  showToast(val === 'follow' ? '生成画幅已设为：跟随原视频' : `生成画幅已切换为 ${val}，提示词与预检已刷新`);
});

// ---------------- 快速换品弹窗（支持新商品名、卖点、目标语言与重新上传新商品图） ----------------
function renderReswapModalThumbs(): void {
  renderAngleThumbStrip($('reswapModalThumbsRow'), reswapModalImages, reswapModalAngles, {
    clearBtnEl: $('reswapModalClearImgsBtn'),
    onChange: renderReswapModalThumbs,
  });
}

$('reswapModalPickImgsBtn').addEventListener('click', async () => {
  const picked = (await window.tkApi.pickImages()) as string[];
  if (!picked?.length) return;
  let overflow = 0;
  for (const p of picked) {
    if (reswapModalImages.includes(p)) continue;
    if (reswapModalImages.length < 4) {
      reswapModalAngles.push(PRODUCT_ANGLE_PRESETS[reswapModalImages.length % 4] || '正面包装');
      reswapModalImages.push(p);
    } else {
      overflow += 1;
    }
  }
  renderReswapModalThumbs();
  if (overflow) showToast('商品图最多 4 张，多出的未添加', 'error');
});

$('reswapModalClearImgsBtn').addEventListener('click', () => {
  reswapModalImages = [];
  reswapModalAngles = [];
  renderReswapModalThumbs();
});

$('reswapBtn').addEventListener('click', () => {
  const proj = activeProject;
  if (!guardManual(proj) || !requireLogin()) return;
  if (!proj.cloudTaskId) {
    showToast('先完成第 1 步原片分析', 'error');
    return;
  }
  ($('reswapModalName') as HTMLInputElement).value = proj.swapProductName || '';
  ($('reswapModalNote') as HTMLTextAreaElement).value = proj.swapProductNote || '';
  ($('reswapModalLang') as HTMLSelectElement).value = proj.targetLanguage || '';
  reswapModalImages = [...(proj.productImages || [])];
  reswapModalAngles = reswapModalImages.map(
    (_img, idx) => proj.productAngles?.[idx]?.label || PRODUCT_ANGLE_PRESETS[idx % 4] || '正面包装',
  );
  renderReswapModalThumbs();
  $('reswapModal').hidden = false;
});

$('confirmReswapBtn').addEventListener('click', (e) => {
  const original = activeProject;
  if (!guardManual(original) || !requireLogin() || !original.cloudTaskId) return;
  const newName = ($('reswapModalName') as HTMLInputElement).value.trim();
  const newNote = ($('reswapModalNote') as HTMLTextAreaElement).value.trim();
  const newLang = ($('reswapModalLang') as HTMLSelectElement).value.trim();
  if (!newName) {
    showToast('请先填写新商品名称', 'error');
    return;
  }
  const nextImages = [...reswapModalImages];
  const nextAngles = buildProductAnglesPayload(nextImages, reswapModalAngles);
  void runAction(e.currentTarget as HTMLButtonElement, '换品重算中', () =>
    trackManual(original, `换品为「${newName}」`, async () => {
      setWorkspaceStatus(`正在上传新商品图并为「${newName}」改写分镜…`, Date.now());
      const created = (await window.tkApi.cloud.submitReswap({
        parentTaskId: original.cloudTaskId,
        swapProductName: newName,
        swapProductNote: newNote,
        productImagePaths: nextImages,
        productAngles: nextAngles,
        targetLanguage: newLang,
      })) as { task_id: string };
      for (let i = 0; i < 120; i += 1) {
        const t = (await window.tkApi.cloud.getTask(created.task_id)) as {
          cost_meta?: ProjectRecord['analysisUsage'];
          status: string;
          output: Record<string, unknown> | null;
          error_msg?: string;
        };
        if (t.status === 'succeeded' && t.output) {
          const proj = await window.tkApi.projects.copyAnalysis(original.jobId) as ProjectRecord;
          proj.title = `${original.title} · ${newName}`;
          proj.refJobs = [];
          proj.qcResults = {};
          proj.swapProductName = newName;
          proj.swapProductNote = newNote;
          proj.targetLanguage = newLang;
          proj.productImages = nextImages;
          proj.productAngles = nextAngles;
          proj.cloudTaskId = created.task_id;
          proj.cloudOutput = t.output;
          proj.analysisUsage = t.cost_meta;
          resetDownstreamForProject(proj);
          if (Array.isArray(t.output.ref_jobs)) {
            proj.refJobs = (t.output.ref_jobs as StoredRefJob[]).map((r, idx) => ({ ...r, index: Number(r.index || idx + 1) }));
          }
          await tryPreFillCleanWhiteProducts(proj);
          await saveProject(proj);
          await getCompiledForProject(proj, true);
          $('reswapModal').hidden = true;
          await openProject(proj.jobId, 'step2');
          setWorkspaceStatus(`已创建「${newName}」副本，原项目已保留`);
          refreshCreditsSoon();
          return;
        }
        if (t.status === 'failed') throw new Error(`换品失败：${t.error_msg || '请稍后重试'}`);
        await sleep(2500);
      }
      throw new Error('换品等太久了，请稍后再看');
    }),
  '换品完成');
});

$('genAllVideosBtn').addEventListener('click', (e) => {
  const proj = activeProject;
  const compiled = activeCompiledNow();
  if (!guardManual(proj) || !requireLogin() || !compiled?.segments.length) return;
  const missing = compiled.segments.filter((s) => !proj.generatedSegVideos[s.index]);
  if (!missing.length) {
    showToast('每段都已经生成过了，要重拍请选中段落点「重新生成本段」');
    return;
  }
  if (!confirmPrecheckIfErrors(compiled, missing)) return;

  const fmt = ($('modelFormatSelect') as HTMLSelectElement).value || 'minimax_h3';
  const activeVid = resolveActiveModel('video', proj);
  const concurrency = resolveVideoConcurrency(Boolean(activeVid?.provider.isOfficial ?? true));
  const btn = e.currentTarget as HTMLButtonElement;
  void runAction(btn, `并行生成 0/${missing.length}`, () =>
    trackManual(proj, `并行生成全部视频（${concurrency}路并发）`, async () => {
      let doneCount = 0;
      projectStatus(proj, `开始并行生成 ${missing.length} 段视频（${concurrency} 路并发）…`, Date.now());
      const poolRes = await runWithConcurrency(missing, concurrency, async (seg) => {
        await generateSegmentVideoForProject(proj, seg, getSegPromptText(proj, seg, fmt));
        doneCount += 1;
        if (btn.isConnected) btn.innerHTML = `<span class="spinner"></span> 并行生成 ${doneCount}/${missing.length}`;
        projectStatus(proj, `并行生成视频中：已完成 ${doneCount}/${missing.length} 段`, Date.now());
      });
      if (poolRes.errors.length > 0) {
        const failedSegs = poolRes.errors.map((x) => `第 ${x.item.index} 段：${cleanErr(x.error)}`).join('；');
        throw new Error(`有 ${poolRes.errors.length} 段生成失败（${failedSegs}）`);
      }
      projectStatus(proj, '全部片段已生成，请检查结果后预览与导出');
    }),
  '全部视频已生成');
});

// ---------------- 第 4 步：合片、纯视频剪映导出与双片对比 ----------------
function getOrderedProjectClips(proj: ProjectRecord): string[] {
  return Object.keys(proj.generatedSegVideos)
    .map(Number)
    .sort((a, b) => a - b)
    .map((k) => proj.generatedSegVideos[k])
    .filter(Boolean);
}

function renderStep4(): void {
  if (!activeProject) return;
  const proj = activeProject;
  const clips = manualComposeClips.length ? manualComposeClips : getOrderedProjectClips(proj);
  const statusBox = $('step4ComposeStatus');
  const missing = missingSegments(proj);
  const manual = manualComposeClips.length > 0;
  $('clipCoverage').textContent = manual ? `已手动选择 ${clips.length} 段，按选择顺序导出，不套用原片字幕。`
    : missing.length ? `缺少第 ${missing.join('、')} 段。仅能导出已有片段，项目仍保留为未完成。` : '';
  ($('exportJianyingSrtChk') as HTMLInputElement).disabled = manual;
  if (!$('composeFinalBtn').classList.contains('is-busy')) $('composeFinalBtn').textContent = manual || missing.length ? '合成所选片段' : '合成 MP4';
  if (manual) {
    statusBox.textContent = '合成或导出将使用手动选择的片段，原项目进度保持不变。';
  } else if (proj.finalVideoPath) {
    statusBox.innerHTML = `${missing.length ? '已合成部分片段' : '已合成成片'}：<strong>${escapeHtml(baseName(proj.finalVideoPath))}</strong> <button class="btn sm" id="revealFinalBtn" style="margin-left:8px">在文件夹中显示</button>`;
    document.getElementById('revealFinalBtn')?.addEventListener('click', () => void revealFile(proj.finalVideoPath));
  } else if (clips.length) {
    statusBox.textContent = `已有 ${clips.length} 段视频${manualComposeClips.length ? '（手动选的）' : ''}，可以合成最终成片或直接导出剪映草稿`;
  } else {
    statusBox.textContent = '还没有视频片段：先去第 3 步生成，或点「手动选片段」导入本地 MP4';
  }

  const jyBox = $('step4JianyingStatus');
  if (proj.jianyingDraftDir) {
    jyBox.hidden = false;
    jyBox.innerHTML = `已导出剪映草稿（纯视频无BGM）：<strong>${escapeHtml(baseName(proj.jianyingDraftDir))}</strong> <button class="btn sm" id="revealJianyingBtn" style="margin-left:8px">打开草稿文件夹</button>`;
    document.getElementById('revealJianyingBtn')?.addEventListener('click', () => {
      if (proj.jianyingDraftDir) void revealFile(proj.jianyingDraftDir);
    });
  } else {
    jyBox.hidden = true;
  }

  const leftVid = $('cmpLeftVideo') as HTMLVideoElement;
  const rightVid = $('cmpRightVideo') as HTMLVideoElement;
  if (proj.sourceVideoPath) {
    const lUrl = toFileUrl(proj.sourceVideoPath);
    if (leftVid.src !== lUrl) leftVid.src = lUrl;
  } else {
    leftVid.pause();
    leftVid.removeAttribute('src');
    leftVid.load();
  }
  const rightPath = (manual ? clips[0] : proj.finalVideoPath || clips[0]) || '';
  if (rightPath) {
    const rUrl = toFileUrl(rightPath);
    if (rightVid.src !== rUrl) rightVid.src = rUrl;
  } else {
    rightVid.pause();
    rightVid.removeAttribute('src');
    rightVid.load();
  }
  applyCompareAudioMode();
  syncWorkspaceLocks();
}

$('pickManualClipsBtn').addEventListener('click', async () => {
  const owner = activeProject;
  const picked = (await window.tkApi.pickVideos()) as string[];
  if (owner === activeProject && currentPage === 'step4' && picked?.length) {
    manualComposeClips = picked;
    renderStep4();
    showToast(`已手动选择 ${picked.length} 段视频（按选择顺序拼接）`);
  }
});

async function composeFinalForProject(proj: ProjectRecord, overrideClips?: string[]): Promise<string> {
  const clips = overrideClips?.length ? overrideClips : getOrderedProjectClips(proj);
  if (!clips.length) throw new Error('没有可以合成的视频片段');
  const res = (await window.tkApi.media.composeFinal({ workDir: proj.workDir, segmentVideos: clips })) as { outputPath: string };
  if (overrideClips?.length) {
    if (activeProject === proj && currentPage === 'step4') {
      ($('cmpRightVideo') as HTMLVideoElement).src = toFileUrl(res.outputPath);
      $('step4ComposeStatus').textContent = '手动片段已合成，文件已保存到项目目录';
    }
    return res.outputPath;
  }
  proj.finalVideoPath = res.outputPath;
  if (missingSegments(proj).length) {
    proj.completedSteps = proj.completedSteps.filter(step => step < 4);
    proj.status = 'draft';
  } else {
    markStepDone(proj, 4);
    proj.status = 'completed';
  }
  proj.currentStep = 4;
  await saveProject(proj);
  refreshStepIfShowing(proj, 4);
  return res.outputPath;
}

$('composeFinalBtn').addEventListener('click', (e) => {
  const proj = activeProject;
  if (!guardManual(proj)) return;
  const partial = missingSegments(proj).length || manualComposeClips.length;
  if (!manualComposeClips.length && !getOrderedProjectClips(proj).length) return showToast('请先生成或导入视频片段', 'error');
  if (partial && !manualComposeClips.length && !window.confirm('仍有未生成的片段，只合成现有片段吗？')) return;
  void runAction(e.currentTarget as HTMLButtonElement, '合成中', () =>
    trackManual(proj, '合成成片', async () => {
      $('step4ComposeStatus').innerHTML = `<span class="spinner"></span> 正在统一音量并拼接…`;
      try {
        const outPath = await composeFinalForProject(proj, manualComposeClips);
        if (activeProject === proj && currentPage === 'step4') void revealFile(outPath);
      } catch (err) {
        if (activeProject === proj && currentPage === 'step4') $('step4ComposeStatus').textContent = `合成失败：${cleanErr(err)}`;
        throw new Error(`「${proj.title}」合成失败，${cleanErr(err)}`);
      }
    }),
  partial ? `「${proj.title}」片段已合成` : `「${proj.title}」成片已合成`);
});

async function runExportJianyingForActive(btn: HTMLButtonElement, customRootDir?: string): Promise<void> {
  const proj = activeProject;
  if (!guardManual(proj)) return;
  const clips = manualComposeClips.length ? manualComposeClips : getOrderedProjectClips(proj);
  if (!clips.length) {
    showToast('没有可导出的视频片段，请先在第 3 步生成或手动选片段', 'error');
    return;
  }
  const segments = compiledCache.get(proj.jobId)?.segments || [];
  const clipRanges = segments.filter(s => proj.generatedSegVideos[s.index]).sort((a,b) => a.index - b.index)
    .map(s => ({ start: s.source_start, end: s.source_end }));
  const includeSrt = !manualComposeClips.length && ($('exportJianyingSrtChk') as HTMLInputElement).checked;
  if (includeSrt && (clipRanges.length !== clips.length || clipRanges.some(r => !(r.end > r.start)))) {
    showToast('无法匹配字幕时间，请取消字幕选项后导出', 'error');
    return;
  }
  const fa = (proj.cloudOutput?.final_analysis || {}) as Record<string, unknown>;
  const audioTimeline = Array.isArray(fa.audio_timeline) ? (fa.audio_timeline as Array<Record<string, unknown>>) : [];
  const swap = (proj.cloudOutput?.swap_adaptation || null) as { dialogue_replacements?: Array<Record<string, unknown>> } | null;

  await runAction(btn, '导出草稿中', () =>
    trackManual(proj, '导出剪映草稿（纯视频无BGM）', async () => {
      const res = (await window.tkApi.media.exportJianying({
        projectTitle: proj.title,
        workDir: proj.workDir,
        draftRootDir: customRootDir || '',
        videoClips: clips,
        includeSrt,
        clipRanges: includeSrt ? clipRanges : undefined,
        audioTimeline: audioTimeline.filter(l => l.include_in_dialogue !== false),
        dialogueReplacements: swap?.dialogue_replacements || [],
      })) as {
        draftName: string;
        draftDir: string;
        clipCount: number;
        totalDurationSec: number;
        srtPath?: string;
        srtCueCount?: number;
      };
      proj.jianyingDraftDir = res.draftDir;
      await saveProject(proj);
      refreshStepIfShowing(proj, 4);
      if (activeProject === proj && currentPage === 'step4') void revealFile(res.draftDir);
      const srtHint = res.srtPath ? `（含 ${res.srtCueCount || 0} 条字幕 .srt）` : '';
      showToast(`已导出纯视频剪映草稿「${res.draftName}」${srtHint}`);
    }),
  );
}

$('exportJianyingBtn').addEventListener('click', (e) => {
  void runExportJianyingForActive(e.currentTarget as HTMLButtonElement);
});

$('exportJianyingPickDirBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget as HTMLButtonElement;
  const owner = activeProject;
  const pickedDir = (await window.tkApi.pickDirectory()) as string | null;
  if (!pickedDir || activeProject !== owner || currentPage !== 'step4') return;
  void runExportJianyingForActive(btn, pickedDir);
});

// 双片同步对比（偏差超过 0.12 秒自动对齐）
const cmpLeft = $('cmpLeftVideo') as HTMLVideoElement;
const cmpRight = $('cmpRightVideo') as HTMLVideoElement;
const cmpScrubber = $('cmpScrubber') as HTMLInputElement;
let driftRaf: number | null = null;

function applyCompareAudioMode(): void {
  const mode = ($('cmpAudioMode') as HTMLSelectElement).value;
  cmpLeft.muted = mode === 'right' || mode === 'mute';
  cmpRight.muted = mode === 'left' || mode === 'mute';
}

function updateCmpClock(): void {
  const dur = Math.max(cmpLeft.duration || 0, cmpRight.duration || 0, 0.01);
  const cur = Math.max(cmpRight.currentTime || 0, cmpLeft.currentTime || 0);
  $('cmpTimeDisplay').textContent = `${fmtMMSS(cur)} / ${fmtMMSS(dur)}`;
  cmpScrubber.value = String(Math.min(1000, Math.round((cur / dur) * 1000)));
}

function startDriftLoop(): void {
  if (driftRaf) cancelAnimationFrame(driftRaf);
  const tick = (): void => {
    if (!cmpLeft.paused && !cmpRight.paused && cmpLeft.src && cmpRight.src) {
      const diff = Math.abs(cmpLeft.currentTime - cmpRight.currentTime);
      if (diff > 0.12 && cmpRight.currentTime < (cmpLeft.duration || 999)) cmpLeft.currentTime = cmpRight.currentTime;
    }
    updateCmpClock();
    if (!cmpLeft.paused || !cmpRight.paused) driftRaf = requestAnimationFrame(tick);
  };
  driftRaf = requestAnimationFrame(tick);
}

function playBoth(): void {
  applyCompareAudioMode();
  const rate = Number(($('cmpSpeed') as HTMLSelectElement).value || 1);
  cmpLeft.playbackRate = rate;
  cmpRight.playbackRate = rate;
  const players = [cmpLeft, cmpRight].filter(v => v.src);
  if (!players.length) return showToast('请先选择要播放的视频', 'error');
  const ticket = ++playSequence;
  void Promise.all(players.map(v => v.play())).then(() => {
    if (ticket === playSequence) startDriftLoop();
  }).catch(err => {
    if (ticket !== playSequence || currentPage !== 'step4') return;
    pauseBoth();
    showToast('对比播放失败，请检查文件或将窗口移到前台重试。' + cleanErr(err), 'error');
  });
}

let playSequence = 0;
function pauseBoth(): void {
  playSequence++;
  cmpLeft.pause();
  cmpRight.pause();
}

$('cmpPlayBothBtn').addEventListener('click', playBoth);
$('cmpPauseBothBtn').addEventListener('click', pauseBoth);
$('cmpRestartBtn').addEventListener('click', () => {
  cmpLeft.currentTime = 0;
  cmpRight.currentTime = 0;
  playBoth();
});
$('cmpAudioMode').addEventListener('change', applyCompareAudioMode);
$('cmpSpeed').addEventListener('change', () => {
  const rate = Number(($('cmpSpeed') as HTMLSelectElement).value || 1);
  cmpLeft.playbackRate = rate;
  cmpRight.playbackRate = rate;
});
cmpScrubber.addEventListener('input', () => {
  const dur = Math.max(cmpLeft.duration || 0, cmpRight.duration || 0, 0.01);
  const target = (Number(cmpScrubber.value) / 1000) * dur;
  if (cmpLeft.src) cmpLeft.currentTime = Math.min(target, cmpLeft.duration || target);
  if (cmpRight.src) cmpRight.currentTime = Math.min(target, cmpRight.duration || target);
  updateCmpClock();
});
$('pickLeftCmpBtn').addEventListener('click', async () => {
  const p = (await window.tkApi.pickVideo()) as string | null;
  if (p) cmpLeft.src = toFileUrl(p);
});
$('pickRightCmpBtn').addEventListener('click', async () => {
  const p = (await window.tkApi.pickVideo()) as string | null;
  if (p) cmpRight.src = toFileUrl(p);
});

window.addEventListener('keydown', (e) => {
  if (currentPage !== 'step4' || document.querySelector('.modal-backdrop:not([hidden]), .drawer-mask:not([hidden])')) return;
  const tag = (e.target as HTMLElement)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.code === 'Space') {
    e.preventDefault();
    if (cmpLeft.paused && cmpRight.paused) playBoth();
    else pauseBoth();
  } else if (e.key === 'r' || e.key === 'R') {
    cmpLeft.currentTime = 0;
    cmpRight.currentTime = 0;
    playBoth();
  } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const delta = e.key === 'ArrowRight' ? 1 : -1;
    if (cmpLeft.src) cmpLeft.currentTime = Math.max(0, cmpLeft.currentTime + delta);
    if (cmpRight.src) cmpRight.currentTime = Math.max(0, cmpRight.currentTime + delta);
    updateCmpClock();
  }
});

// ---------------- 模型设置（生图 / 生视频分开，各自只生效一个） ----------------
function renderSettingsPage(): void {
  const actImg = resolveActiveModel('image');
  const actVid = resolveActiveModel('video');
  $('activeModelSummaryPills').innerHTML = `
    <span class="tag ok">当前图片：${escapeHtml(actImg ? modelLabel(actImg.provider, actImg.model) : '未选')}</span>
    <span class="tag ai">当前视频：${escapeHtml(actVid ? modelLabel(actVid.provider, actVid.model) : '未选')}</span>
  `;

  document.querySelectorAll<HTMLButtonElement>('#settingsCategoryTabs .subtab').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.stab === settingsCategory);
  });

  const catProviders = providersState.providers.filter((p) => p.category === settingsCategory);
  if (!catProviders.some((p) => p.id === selectedProviderId)) selectedProviderId = catProviders[0]?.id || '';
  const activeKey = settingsCategory === 'image' ? providersState.activeImageKey : providersState.activeVideoKey;

  const sections: Array<{ group: ProviderGroup; title: string }> = [
    { group: 'studio_official', title: '官方服务' },
    { group: 'workflow_engine', title: '工作流接入' },
    { group: 'vendor_official', title: '各大厂商官方' },
    { group: 'custom', title: '我的自定义' },
  ];

  const sidebar = $('providerSidebar');
  sidebar.innerHTML = sections
    .map((sec) => {
      const items = catProviders.filter((p) => p.group === sec.group);
      const headerRight = sec.group === 'custom' ? '<button class="btn sm" id="sidebarAddCustomBtn">＋ 添加</button>' : '';
      const listHtml = items.length
        ? items
            .map((p) => {
              const isUsing = activeKey.startsWith(`${p.id}::`);
              const configured = p.isOfficial || Boolean(p.apiKey) || Boolean(p.workflowPath);
              const sub = isUsing
                ? '✓ 当前使用中'
                : p.isOfficial
                  ? '积分直用 · 不用填 Key'
                  : configured
                    ? '已配置'
                    : p.engineType === 'comfyui'
                      ? '填本地地址即可'
                      : '填 Key 就能用';
              return `
                <button class="prov-item ${p.id === selectedProviderId ? 'is-active' : ''}" data-sel-prov="${escapeHtml(p.id)}">
                  <div class="prov-meta">
                    <div class="prov-name">${escapeHtml(p.name)}</div>
                    <div class="prov-sub">${sub}</div>
                  </div>
                  <span class="prov-dot ${isUsing || configured ? 'on' : 'off'}"></span>
                </button>`;
            })
            .join('')
        : `<div class="muted" style="padding:6px 10px">还没有自定义${settingsCategory === 'image' ? '图片' : '视频'}</div>`;
      return `<div class="sidebar-section-label"><span>${sec.title}</span>${headerRight}</div>${listHtml}`;
    })
    .join('');

  sidebar.querySelectorAll<HTMLButtonElement>('[data-sel-prov]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedProviderId = btn.dataset.selProv!;
      renderSettingsPage();
    });
  });
  document.getElementById('sidebarAddCustomBtn')?.addEventListener('click', () => openAddProviderModal(settingsCategory));
  renderProviderDetailPanel();
}

function nodeMappingRows(mappings: NodeMapping[]): string {
  return mappings
    .map(
      (m, idx) => `
      <div class="row mt-8">
        <span style="width:110px">${escapeHtml(m.label)}</span>
        <input type="text" data-map-node="${idx}" value="${escapeHtml(m.nodeId)}" placeholder="节点号" style="width:90px" />
        <input type="text" data-map-field="${idx}" value="${escapeHtml(m.field)}" placeholder="字段名" style="flex:1" />
      </div>`,
    )
    .join('');
}

function renderProviderDetailPanel(): void {
  const panel = $('providerDetailPanel');
  const prov = providersState.providers.find((p) => p.id === selectedProviderId);
  if (!prov) {
    panel.innerHTML = '<div class="empty-box">在左侧选一个模型来源</div>';
    return;
  }
  const activeKey = prov.category === 'image' ? providersState.activeImageKey : providersState.activeVideoKey;
  const isCustom = prov.group === 'custom';

  let configHtml = '';
  if (prov.isOfficial) {
    configHtml = `
      <div class="card-subtle mt-12">
        <div class="row-between">
          <div>
            <strong>已接入官方服务</strong>
            <div class="muted mt-8">登录后直接扣积分使用，不用填地址和 Key；生成失败自动退积分</div>
          </div>
          <span class="tag ok">开箱即用</span>
        </div>
      </div>`;
  } else if (prov.engineType === 'comfyui') {
    configHtml = `
      <div class="card-subtle mt-12">
        <div class="row">
          <div style="flex:1.2;min-width:220px">
            <label class="muted">本地 ComfyUI 地址</label>
            <input type="text" id="provBaseUrlInput" value="${escapeHtml(prov.baseUrl)}" placeholder="http://127.0.0.1:8188" style="width:100%;margin-top:4px" />
          </div>
          <div style="flex:1;min-width:220px">
            <label class="muted">工作流文件</label>
            <div class="row" style="margin-top:4px">
              <button class="btn" id="pickComfyWorkflowBtn">选择工作流文件</button>
              <span class="muted">${escapeHtml(prov.workflowName || '还没选')}</span>
            </div>
          </div>
        </div>
        <div class="mt-12">
          <div class="muted" style="margin-bottom:6px">节点对应关系（按你工作流里的节点编号填）</div>
          ${nodeMappingRows(prov.nodeMappings || [])}
        </div>
      </div>`;
  } else if (prov.engineType === 'runninghub') {
    configHtml = `
      <div class="card-subtle mt-12">
        <div class="row">
          <div style="flex:1;min-width:200px">
            <label class="muted">接口地址</label>
            <input type="text" id="provBaseUrlInput" value="${escapeHtml(prov.baseUrl)}" style="width:100%;margin-top:4px" />
          </div>
          <div style="flex:1;min-width:200px">
            <label class="muted">API Key（只加密存在本机）</label>
            <input type="password" id="provApiKeyInput" value="${escapeHtml(prov.apiKey)}" placeholder="填自己的 RunningHub Key" style="width:100%;margin-top:4px" />
          </div>
        </div>
        <div class="row mt-12">
          <div style="flex:1;min-width:220px">
            <label class="muted">App ID / 工作流 ID</label>
            <input type="text" id="provAppIdInput" value="${escapeHtml(prov.appId || '')}" placeholder="填 RunningHub 上的应用 ID" style="width:100%;margin-top:4px" />
          </div>
          <div style="align-self:flex-end"><button class="btn white" id="fetchRhNodesBtn">拉取节点</button></div>
        </div>
        <div class="mt-12">
          <div class="muted" style="margin-bottom:6px">节点绑定（拉取后自动填好，也可以手动改）</div>
          ${nodeMappingRows(prov.nodeMappings || [])}
        </div>
      </div>`;
  } else {
    configHtml = `
      <div class="card-subtle mt-12">
        <div class="row">
          <div style="flex:1.1;min-width:220px">
            <label class="muted">接口地址（Base URL）</label>
            <input type="text" id="provBaseUrlInput" value="${escapeHtml(prov.baseUrl)}" style="width:100%;margin-top:4px" />
          </div>
          <div style="flex:1;min-width:220px">
            <label class="muted">API Key（只加密存在本机）</label>
            <input type="password" id="provApiKeyInput" value="${escapeHtml(prov.apiKey)}" placeholder="填入你的 Key 就能直连" style="width:100%;margin-top:4px" />
          </div>
        </div>
      </div>`;
  }

  const modelsHtml = prov.models
    .map((m, mIdx) => {
      const key = `${prov.id}::${m.id}`;
      const isCurrent = activeKey === key;
      const canDelete = !prov.isOfficial && (prov.models.length > 1 || isCustom);
      return `
        <div class="model-row">
          <div>
            <div><strong>${escapeHtml(m.name)}</strong> <span class="muted mono" style="margin-left:6px">${escapeHtml(m.id)}</span></div>
            <div class="muted mt-8">${escapeHtml(m.meta || '已配置可用')}</div>
          </div>
          <div class="row">
            ${isCurrent ? '<span class="tag ok">✓ 当前使用中</span>' : `<button class="btn white sm" data-use-model="${escapeHtml(key)}">使用此模型</button>`}
            ${canDelete ? `<button class="btn sm danger" data-del-model="${mIdx}">删除</button>` : ''}
          </div>
        </div>`;
    })
    .join('');

  panel.innerHTML = `
    <div class="row-between">
      <div>
        <div class="row"><h3>${escapeHtml(prov.name)}</h3><span class="tag ai">${escapeHtml(prov.badge)}</span></div>
        <div class="muted mt-8">${escapeHtml(prov.statusText)}</div>
      </div>
      <div class="row">
        <button class="btn sm" id="testProvBtn">测试连接</button>
        ${isCustom ? '<button class="btn sm danger" id="deleteCustomProvBtn">删除供应商</button>' : ''}
      </div>
    </div>
    <div class="muted mt-8" id="provTestResult"></div>
    ${configHtml}
    <div class="row-between mt-16" style="margin-bottom:10px">
      <strong>可用${prov.category === 'image' ? '图片' : '视频'}模型（${prov.models.length}）</strong>
      ${!prov.isOfficial ? '<button class="btn white sm" id="openAddModelBtn">＋ 添加模型</button>' : ''}
    </div>
    <div>${modelsHtml || '<div class="empty-box">还没有模型，点右上角添加</div>'}</div>
  `;

  const persistProviderEdits = async (silent = true, workflow?: { filePath: string; fileName: string }): Promise<void> => {
    const current = providersState.providers.find(p => p.id === prov.id);
    if (!current) return;
    const edited = structuredClone(current);
    if (workflow) {
      edited.workflowPath = workflow.filePath;
      edited.workflowName = workflow.fileName;
    }
    const urlEl = document.getElementById('provBaseUrlInput') as HTMLInputElement | null;
    const keyEl = document.getElementById('provApiKeyInput') as HTMLInputElement | null;
    const appEl = document.getElementById('provAppIdInput') as HTMLInputElement | null;
    if (urlEl) edited.baseUrl = urlEl.value.trim();
    if (keyEl) edited.apiKey = keyEl.value.trim();
    if (appEl) edited.appId = appEl.value.trim();
    if (edited.nodeMappings) {
      panel.querySelectorAll<HTMLInputElement>('[data-map-node]').forEach((inp) => {
        const m = edited.nodeMappings?.[Number(inp.dataset.mapNode)];
        if (m) m.nodeId = inp.value.trim();
      });
      panel.querySelectorAll<HTMLInputElement>('[data-map-field]').forEach((inp) => {
        const m = edited.nodeMappings?.[Number(inp.dataset.mapField)];
        if (m) m.field = inp.value.trim();
      });
    }
    providersState = (await window.tkApi.providers.save({ ...providersState, providers: providersState.providers.map(p => p.id === edited.id ? edited : p) })) as ProvidersState;
    syncModelSelectors();
    if (!silent) showToast('已保存');
  };

  panel.querySelectorAll('input').forEach((inp) => {
    inp.addEventListener('change', () => void persistProviderEdits(false).catch(err => showToast('设置保存失败，' + cleanErr(err), 'error')));
  });

  document.getElementById('pickComfyWorkflowBtn')?.addEventListener('click', async () => {
    const picked = (await window.tkApi.pickWorkflowFile()) as { filePath: string; fileName: string } | null;
    if (!picked) return;
    await runAction($('pickComfyWorkflowBtn') as HTMLButtonElement, '保存中', async () => {
      await persistProviderEdits(true, picked);
      renderSettingsPage();
    }, `已载入工作流：${picked.fileName}`);
  });

  document.getElementById('fetchRhNodesBtn')?.addEventListener('click', (e) => {
    void runAction(e.currentTarget as HTMLButtonElement, '拉取中', async () => {
      await persistProviderEdits();
      const res = (await window.tkApi.providers.fetchRunningHubNodes(prov.id)) as { ok: boolean; detail: string };
      if (!res.ok) throw new Error(res.detail);
      providersState = (await window.tkApi.providers.load()) as ProvidersState;
      renderSettingsPage();
      showToast(res.detail);
    });
  });

  $('testProvBtn').addEventListener('click', (e) => {
    void runAction(e.currentTarget as HTMLButtonElement, '测试中', async () => {
      await persistProviderEdits();
      const res = (await window.tkApi.providers.test(prov.id)) as { ok: boolean; detail: string };
      const resEl = document.getElementById('provTestResult');
      if (resEl) {
        resEl.textContent = res.ok ? `✓ ${res.detail}` : `✕ ${res.detail}`;
        resEl.style.color = res.ok ? '#6ee7b7' : '#fca5a5';
      }
    });
  });

  document.getElementById('deleteCustomProvBtn')?.addEventListener('click', async () => {
    if (!window.confirm(`确定删除「${prov.name}」？`)) return;
    providersState.providers = providersState.providers.filter((p) => p.id !== prov.id);
    if (providersState.activeImageKey.startsWith(`${prov.id}::`)) providersState.activeImageKey = OFFICIAL_IMAGE_KEY;
    if (providersState.activeVideoKey.startsWith(`${prov.id}::`)) providersState.activeVideoKey = OFFICIAL_VIDEO_KEY;
    providersState = (await window.tkApi.providers.save(providersState as unknown as Record<string, unknown>)) as ProvidersState;
    syncModelSelectors();
    renderSettingsPage();
    showToast('已删除，已自动切回官方模型');
  });

  document.getElementById('openAddModelBtn')?.addEventListener('click', () => {
    addModelTargetProviderId = prov.id;
    $('addModelModalTitle').textContent = `给「${prov.name}」添加模型`;
    ($('newModelIdInput') as HTMLInputElement).value = '';
    ($('newModelNameInput') as HTMLInputElement).value = '';
    $('newModelDialectWrap').hidden = prov.category !== 'video';
    $('addModelModal').hidden = false;
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-use-model]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void runAction(btn, '切换中', async () => {
        await persistProviderEdits();
        await setActiveModelKey(prov.category, btn.dataset.useModel!);
      }, '已切换当前使用模型');
    });
  });

  panel.querySelectorAll<HTMLButtonElement>('[data-del-model]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.delModel);
      const target = prov.models[idx];
      if (!target || !window.confirm(`确定删除模型「${target.name}」？`)) return;
      prov.models.splice(idx, 1);
      const removedKey = `${prov.id}::${target.id}`;
      if (prov.category === 'image' && providersState.activeImageKey === removedKey) providersState.activeImageKey = OFFICIAL_IMAGE_KEY;
      if (prov.category === 'video' && providersState.activeVideoKey === removedKey) providersState.activeVideoKey = OFFICIAL_VIDEO_KEY;
      providersState = (await window.tkApi.providers.save(providersState as unknown as Record<string, unknown>)) as ProvidersState;
      syncModelSelectors();
      renderSettingsPage();
      showToast('模型已删除');
    });
  });
}

document.querySelectorAll<HTMLButtonElement>('#settingsCategoryTabs .subtab').forEach((btn) => {
  btn.addEventListener('click', () => {
    settingsCategory = (btn.dataset.stab as ModelCategory) || 'image';
    renderSettingsPage();
  });
});

$('confirmAddModelBtn').addEventListener('click', async () => {
  const prov = providersState.providers.find((p) => p.id === addModelTargetProviderId);
  if (!prov) return;
  const id = ($('newModelIdInput') as HTMLInputElement).value.trim();
  const name = ($('newModelNameInput') as HTMLInputElement).value.trim() || id;
  if (!id) {
    showToast('先填模型 ID', 'error');
    return;
  }
  if (prov.models.some((m) => m.id === id)) {
    showToast('这个模型 ID 已经有了', 'error');
    return;
  }
  const dialect: PromptDialect =
    prov.category === 'video' ? ((($('newModelDialectInput') as HTMLSelectElement).value as PromptDialect) || 'minimax_h3') : 'img';
  await runAction($('confirmAddModelBtn') as HTMLButtonElement, '保存中', async () => {
    const next = structuredClone(providersState);
    next.providers.find(p => p.id === prov.id)!.models.push({ id, name, kind: prov.category, dialect, meta: '手动添加的模型' });
    providersState = (await window.tkApi.providers.save(next as unknown as Record<string, unknown>)) as ProvidersState;
    $('addModelModal').hidden = true;
    syncModelSelectors();
    renderSettingsPage();
    showToast(`已添加模型：${name}`);
  });
});

function fillProtocolOptions(cat: ModelCategory): void {
  const sel = $('newProvProtocol') as HTMLSelectElement;
  sel.innerHTML =
    cat === 'image'
      ? `
      <option value="openai_image">通用 OpenAI 图片生成格式（最常见）</option>
      <option value="google_image">Google Gemini 图片生成格式</option>
      <option value="dashscope_image">阿里云百炼图片生成格式</option>
      <option value="volc_image">火山方舟 / 即梦图片生成格式</option>
      <option value="comfyui_workflow">本地 ComfyUI 工作流</option>
      <option value="runninghub_workflow">RunningHub 云端工作流</option>`
      : `
      <option value="generic_video_async">通用异步视频生成格式</option>
      <option value="minimax_async">MiniMax 官方视频生成格式</option>
      <option value="seedance_v2">火山 / 即梦官方视频生成格式</option>
      <option value="dashscope_async">阿里云百炼 Wan 视频生成格式</option>
      <option value="kling_async">可灵官方视频生成格式</option>
      <option value="google_veo">Google Veo 官方视频生成格式</option>
      <option value="comfyui_workflow">本地 ComfyUI 工作流</option>
      <option value="runninghub_workflow">RunningHub 云端工作流</option>`;
}

function openAddProviderModal(cat: ModelCategory): void {
  ($('newProvCategory') as HTMLSelectElement).value = cat;
  fillProtocolOptions(cat);
  for (const id of ['newProvName', 'newProvUrl', 'newProvKey', 'newProvModelId', 'newProvModelLabel']) {
    ($(id) as HTMLInputElement).value = '';
  }
  $('addProviderModal').hidden = false;
}

$('openAddProviderBtn').addEventListener('click', () => openAddProviderModal(settingsCategory));
$('newProvCategory').addEventListener('change', (e) => fillProtocolOptions((e.target as HTMLSelectElement).value as ModelCategory));

$('confirmAddProviderBtn').addEventListener('click', async () => {
  const category = (($('newProvCategory') as HTMLSelectElement).value as ModelCategory) || 'image';
  const name = ($('newProvName') as HTMLInputElement).value.trim();
  const protocol = ($('newProvProtocol') as HTMLSelectElement).value;
  const baseUrl = ($('newProvUrl') as HTMLInputElement).value.trim();
  const apiKey = ($('newProvKey') as HTMLInputElement).value.trim();
  const modelId = ($('newProvModelId') as HTMLInputElement).value.trim() || 'default-model';
  const modelName = ($('newProvModelLabel') as HTMLInputElement).value.trim() || modelId;
  if (!name || !baseUrl) {
    showToast('名称和接口地址要填好', 'error');
    return;
  }

  const id = `custom-${category}-${Date.now().toString(36)}`;
  const engineType = protocol === 'comfyui_workflow' ? 'comfyui' : protocol === 'runninghub_workflow' ? 'runninghub' : undefined;
  const dialect: PromptDialect =
    category === 'image'
      ? 'img'
      : protocol === 'dashscope_async'
        ? 'wan_30'
        : protocol === 'seedance_v2' || protocol === 'kling_async' || protocol === 'google_veo'
          ? 'seedance_25'
          : 'minimax_h3';

  await runAction($('confirmAddProviderBtn') as HTMLButtonElement, '保存中', async () => {
    const next = structuredClone(providersState);
    next.providers.push({
      id,
      category,
      group: 'custom',
      engineType,
      name,
      badge: '自定义',
      isOfficial: false,
      protocol,
      baseUrl,
      apiKey,
      statusText: '你手动添加的接口，Key 只加密存在本机',
      models: [{ id: modelId, name: modelName, kind: category, dialect, meta: '自定义接口直连' }],
    });
    const newKey = `${id}::${modelId}`;
    if (category === 'image') next.activeImageKey = newKey;
    else next.activeVideoKey = newKey;
    providersState = (await window.tkApi.providers.save(next as unknown as Record<string, unknown>)) as ProvidersState;

    $('addProviderModal').hidden = true;
    settingsCategory = category;
    selectedProviderId = id;
    syncModelSelectors();
    renderSettingsPage();
    showToast(`已添加并启用「${name}」`);
  });
});

// ---------------- 启动 ----------------
// 还有任务在跑时关窗口，交给主进程弹确认框
window.addEventListener('beforeunload', (e) => {
  if (isBatchRunning || manualBusy.size > 0 || stagedPreparing) {
    e.preventDefault();
    e.returnValue = '';
  }
});
function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => Number(n) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function checkClientUpdate(): Promise<void> {
  try {
    const [info, ver] = await Promise.all([
      window.tkApi.appInfo() as Promise<{ version?: string }>,
      window.tkApi.cloud.version() as Promise<{ latest_version?: string; min_version?: string; release_notes?: string }>,
    ]);
    const current = info?.version || '0.0.0';
    const latest = ver?.latest_version || '';
    if (latest && compareSemver(latest, current) > 0) {
      const tag = $('appVersionTag');
      tag.textContent = `v${current} → 新版 v${latest}`;
      tag.title = ver.release_notes || `有新版本 v${latest} 可用`;
      showToast(`发现新版本 v${latest}（当前 v${current}）`);
    }
  } catch {
    // 忽略版本检测网络错误，不阻塞启动
  }
}

async function boot(): Promise<void> {
  providersState = (await window.tkApi.providers.load()) as ProvidersState;
  restoreMode();
  $('projectsTab').classList.add('active');
  syncModelSelectors();
  renderStagedVideos();
  renderStagedProducts();

  await Promise.all([refreshAccountUI(), loadProjectsAndRender()]);
  void checkClientUpdate();
  // 上次异常退出时状态停在「制作中」的项目，标记为没跑完，方便继续
  for (const p of projectListSorted()) {
    if (p.status === 'running' && !isJobBusy(p.jobId)) {
      p.awaitingReview = false;
      p.status = 'paused';
      await saveProject(p);
    }
  }
  updateRunningUi();
}

void boot();
