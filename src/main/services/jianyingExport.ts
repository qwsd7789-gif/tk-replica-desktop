import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { probeMedia } from './ffmpeg';

export interface SrtTimelineEntry {
  start_time?: string | number;
  end_time?: string | number;
  type?: string;
  speaker?: string;
  content?: string;
  text?: string;
}

export interface JianyingExportOptions {
  projectTitle: string;
  draftRootDir: string;
  videoClips: string[];
  includeSrt?: boolean;
  audioTimeline?: SrtTimelineEntry[];
  clipRanges?: Array<{ start: number; end: number }>;
  dialogueTransform?: (text: string) => string;
}

export interface JianyingExportResult {
  draftName: string;
  draftDir: string;
  clipCount: number;
  totalDurationSec: number;
  srtPath?: string;
  srtCueCount: number;
}

function uid(): string {
  return crypto.randomUUID().toUpperCase();
}

function toUs(sec: number): number {
  return Math.max(0, Math.round(sec * 1_000_000));
}

function sanitizeTitle(raw: string): string {
  const cleaned = String(raw || 'TK复刻')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'TK复刻').slice(0, 36);
}

/**
 * Parse timestamps like "00:01.25", "00:00:01,250", "1.5s", or numeric seconds into seconds.
 */
export function parseTimecodeToSec(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, raw);
  const s = String(raw ?? '')
    .trim()
    .replace(/s$/i, '')
    .replace(',', '.');
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    return Math.max(0, Number(s));
  }
  const parts = s.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return Math.max(0, parts[0] * 60 + parts[1]);
  if (parts.length === 3) return Math.max(0, parts[0] * 3600 + parts[1] * 60 + parts[2]);
  return null;
}

function formatSrtTime(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * Build standard SRT subtitle content from Stage 1 `audio_timeline` speech entries.
 */
export function buildSrtFromAudioTimeline(
  audioTimeline: SrtTimelineEntry[],
  dialogueTransform?: (text: string) => string,
  ranges?: Array<{ start: number; end: number; duration: number }>,
): { srtText: string; cueCount: number } {
  const cues: Array<{ start: number; end: number; text: string }> = [];
  for (const item of audioTimeline || []) {
    const typeStr = String(item?.type || '').trim();
    if (typeStr && !/口播|画外音|旁白|对白|speech|voice|dialogue|narration/i.test(typeStr)) {
      continue;
    }
    const rawText = String(item?.content ?? item?.text ?? '').trim();
    if (!rawText) continue;
    const text = dialogueTransform ? dialogueTransform(rawText).trim() : rawText;
    if (!text) continue;
    const start = parseTimecodeToSec(item?.start_time);
    const endRaw = parseTimecodeToSec(item?.end_time);
    if (start === null) continue;
    const end = endRaw !== null && endRaw > start ? endRaw : start + 1.5;
    if (!ranges) {
      cues.push({ start, end, text });
      continue;
    }
    let offset = 0;
    for (const range of ranges) {
      const span = range.end - range.start;
      if (span > 0 && start < range.end && end > range.start) {
        const scale = range.duration / span;
        const from = offset + Math.max(0, start - range.start) * scale;
        const to = offset + Math.min(span, end - range.start) * scale;
        const previous = cues.at(-1);
        if (previous?.text === text && Math.abs(previous.end - from) < 0.001) previous.end = to;
        else if (to - from >= 0.001) cues.push({ start: from, end: to, text });
      }
      offset += range.duration;
    }
  }
  cues.sort((a, b) => a.start - b.start);
  const blocks = cues.map((cue, idx) => `${idx + 1}\n${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\n${cue.text}\n`);
  return {
    srtText: blocks.join('\n'),
    cueCount: cues.length,
  };
}

/**
 * Pure TypeScript lightweight Jianying Pro 5.9 draft exporter:
 * - Main video track ONLY (concatenated generated segment clips with native audio preserved).
 * - Strictly NO BGM audio track and NO sticker / Remotion overlay tracks.
 * - Optional accompanying `subtitles.srt` generated from `audio_timeline`.
 */
export async function exportJianyingDraft(options: JianyingExportOptions): Promise<JianyingExportResult> {
  const { projectTitle, draftRootDir, videoClips, includeSrt = false, audioTimeline = [], dialogueTransform } = options;
  const validClips = videoClips || [];
  const missing = validClips.findIndex(p => !p || !fs.existsSync(p));
  if (missing >= 0) throw new Error(`第 ${missing + 1} 个视频文件不存在，请重新选择`);
  if (options.clipRanges && options.clipRanges.length !== validClips.length) throw new Error('字幕时间与片段数量不一致');
  if (!validClips.length) throw new Error('没有可导出的视频片段');

  fs.mkdirSync(draftRootDir, { recursive: true });
  const titleClean = sanitizeTitle(projectTitle);

  // Allocate non-colliding versioned draft directory name
  let minor = 0;
  let draftName = `TK复刻_${titleClean}_v1.${minor}`;
  while (fs.existsSync(path.join(draftRootDir, draftName))) {
    minor += 1;
    draftName = `TK复刻_${titleClean}_v1.${minor}`;
  }

  const draftDir = path.join(draftRootDir, draftName);
  const resDir = path.join(draftDir, 'Resources');
  fs.mkdirSync(resDir, { recursive: true });

  const firstMeta = await probeMedia(validClips[0]);
  const canvasW = firstMeta.width || 1080;
  const canvasH = firstMeta.height || 1920;

  const videoMaterials: Array<Record<string, unknown>> = [];
  const speeds: Array<Record<string, unknown>> = [];
  const mainSegments: Array<Record<string, unknown>> = [];

  const durations: number[] = [];
  let cursorUs = 0;
  for (let i = 0; i < validClips.length; i += 1) {
    const src = validClips[i];
    const meta = await probeMedia(src);
    const dst = path.join(resDir, `clip_${String(i + 1).padStart(2, '0')}${path.extname(src) || '.mp4'}`);
    fs.copyFileSync(src, dst);

    const matId = uid();
    const speedId = uid();
    const durUs = toUs(meta.durationSec);
    durations.push(durUs / 1_000_000);
    videoMaterials.push({
      id: matId,
      type: 'video',
      path: dst,
      material_name: path.basename(dst),
      width: meta.width || canvasW,
      height: meta.height || canvasH,
      duration: durUs,
      crop: {
        upper_left_x: 0,
        upper_left_y: 0,
        upper_right_x: 1,
        upper_right_y: 0,
        lower_left_x: 0,
        lower_left_y: 1,
        lower_right_x: 1,
        lower_right_y: 1,
      },
    });
    speeds.push({ id: speedId, mode: 0, speed: 1.0, type: 'speed' });
    mainSegments.push({
      id: uid(),
      material_id: matId,
      extra_material_refs: [speedId],
      source_timerange: { start: 0, duration: durUs },
      target_timerange: { start: cursorUs, duration: durUs },
      volume: 1.0,
      clip: {
        alpha: 1.0,
        flip: { horizontal: false, vertical: false },
        rotation: 0.0,
        scale: { x: 1.0, y: 1.0 },
        transform: { x: 0.0, y: 0.0 },
      },
      visible: true,
    });
    cursorUs += durUs;
  }

  // Strictly single pure-video main track (no BGM audio track, no stickers/overlays)
  const tracks: Array<Record<string, unknown>> = [
    { id: uid(), type: 'video', attribute: 0, flag: 0, name: '主视频轨', segments: mainSegments },
  ];

  const nowUs = Date.now() * 1000;
  const draftId = uid();
  const draftContent = {
    id: draftId,
    version: 360000,
    fps: 30.0,
    duration: cursorUs,
    canvas_config: { width: canvasW, height: canvasH, ratio: 'original' },
    materials: {
      videos: videoMaterials,
      audios: [],
      speeds,
      texts: [],
      stickers: [],
      effects: [],
    },
    tracks,
    create_time: Math.floor(Date.now() / 1000),
    update_time: Math.floor(Date.now() / 1000),
  };

  const draftMetaInfo = {
    draft_id: draftId,
    draft_name: draftName,
    draft_fold_path: draftDir,
    draft_root_path: draftRootDir,
    tm_draft_create: nowUs,
    tm_draft_modified: nowUs,
    tm_duration: cursorUs,
    draft_materials: [
      { type: 0, value: videoMaterials.map((m) => ({ id: m.id, file_Path: m.path, extra_info: m.material_name })) },
    ],
  };

  fs.writeFileSync(path.join(draftDir, 'draft_content.json'), JSON.stringify(draftContent, null, 2), 'utf8');
  fs.writeFileSync(path.join(draftDir, 'draft_meta_info.json'), JSON.stringify(draftMetaInfo, null, 2), 'utf8');

  let srtPath: string | undefined;
  let srtCueCount = 0;
  if (includeSrt) {
    const ranges = options.clipRanges?.map((range, i) => ({ ...range, duration: durations[i] }));
    const built = buildSrtFromAudioTimeline(audioTimeline, dialogueTransform, ranges);
    if (built.cueCount > 0) {
      srtPath = path.join(draftDir, 'subtitles.srt');
      fs.writeFileSync(srtPath, built.srtText, 'utf8');
      srtCueCount = built.cueCount;
    }
  }

  return {
    draftName,
    draftDir,
    clipCount: validClips.length,
    totalDurationSec: Math.round((cursorUs / 1_000_000) * 1000) / 1000,
    srtPath,
    srtCueCount,
  };
}
