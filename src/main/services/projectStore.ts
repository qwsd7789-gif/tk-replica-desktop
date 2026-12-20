import fs from 'node:fs';
import path from 'node:path';
import type { L0QcResult } from './ffmpeg';

export type VideoAspectOverride = 'follow' | '9:16' | '16:9' | '1:1' | '3:4' | '4:3';

export interface ProductAngleItem {
  index: number;
  label: string;
  best_for?: string;
}

export interface PromptHistoryEntry {
  ts: string;
  source: 'compile' | 'manual' | 'ai';
  prompt: string;
  note?: string;
}

export interface StoredRefJob {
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

export interface ProjectRecord {
  jobId: string;
  groupId?: string;
  groupItemId?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  workDir: string;
  sourceVideoPath: string;
  sourceHash?: string;
  analysisUsage?: Record<string, unknown>;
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
  customPrompts?: Record<number, string>;
  promptHistory?: Record<number, PromptHistoryEntry[]>;
  qcResults?: Record<number, Record<string, unknown>>;
  finalVideoPath: string;
  jianyingDraftDir?: string;
  currentStep: number;
  completedSteps: number[];
  status: 'draft' | 'running' | 'paused' | 'completed' | 'failed';
  lastError: string;
  reqSeq?: Record<string, number>;
  refsApprovedForVideo?: boolean;
  pauseAfterRefs?: boolean;
  awaitingReview?: boolean;
  imageModelKey?: string;
  videoModelKey?: string;
}

function readProject(file: string): ProjectRecord {
  const project = JSON.parse(fs.readFileSync(file, 'utf8')) as ProjectRecord;
  if (project.videoModelKey === 'haoge-official-video::official-h3-1080p') {
    project.videoModelKey = 'haoge-official-video::official-h3-768p';
  }
  return project;
}

export class ProjectStore {
  private rootDir: string;

  constructor(projectsRootDir: string) {
    this.rootDir = projectsRootDir;
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  private getMetaPath(jobId: string): string {
    return path.join(this.rootDir, jobId, 'project.json');
  }

  list(): ProjectRecord[] {
    if (!fs.existsSync(this.rootDir)) return [];
    const entries = fs.readdirSync(this.rootDir, { withFileTypes: true });
    const projects: ProjectRecord[] = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const metaFile = path.join(this.rootDir, ent.name, 'project.json');
      if (!fs.existsSync(metaFile)) continue;
      try {
        const parsed = readProject(metaFile);
        if (parsed && parsed.jobId) projects.push(parsed);
      } catch {
        // skip corrupted record
      }
    }
    projects.sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
    return projects;
  }

  get(jobId: string): ProjectRecord | null {
    const p = this.getMetaPath(jobId);
    if (!fs.existsSync(p)) return null;
    try {
      return readProject(p);
    } catch {
      return null;
    }
  }

  save(record: ProjectRecord): ProjectRecord {
    const now = new Date().toISOString();
    const next: ProjectRecord = {
      ...record,
      createdAt: record.createdAt || now,
      updatedAt: now,
    };
    const dir = path.join(this.rootDir, next.jobId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(next, null, 2), 'utf8');
    return next;
  }

  // A variant owns its analysis files. Deleting the original must not break it.
  async copyAnalysis(jobId: string, newId: string): Promise<ProjectRecord> {
    const source = this.get(jobId);
    if (!source) throw new Error('原项目不存在');
    const workDir = path.join(this.rootDir, newId);
    const prep = path.join(workDir, '00_prep');
    await fs.promises.mkdir(workDir);
    try {
      await fs.promises.mkdir(prep);
      const copy = async (file: string): Promise<string> => {
        if (!file || !file.startsWith(path.resolve(source.workDir) + path.sep)) return file;
        const next = path.join(prep, path.basename(file));
        if (fs.existsSync(file)) await fs.promises.copyFile(file, next);
        return next;
      };
      for (const key of ['sourceVideoPath', 'proxyVideoPath', 'firstFramePath', 'hookContactSheetPath', 'audioPath', 'fullSheetPath'] as const) {
        const file = source[key];
        if (file) source[key] = await copy(file);
      }
      const now = new Date().toISOString();
      return { ...source, jobId: newId, workDir, createdAt: now, updatedAt: now };
    } catch (err) {
      await fs.promises.rm(workDir, { recursive: true, force: true });
      throw err;
    }
  }

  delete(jobId: string): boolean {
    const dir = path.join(this.rootDir, path.basename(jobId));
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }
}
