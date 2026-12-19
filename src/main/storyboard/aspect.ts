import type { AspectSpec, RefJob } from './types.js';

export const ASPECT_ZH_LABELS: Record<string, string> = {
  '9:16': '9:16 竖屏',
  '16:9': '16:9 横屏',
  '3:4': '3:4 竖屏',
  '4:3': '4:3 横屏',
  '1:1': '1:1 方形',
};

const KNOWN_ASPECT_RE = /(?<![\d:])(9:16|16:9|3:4|4:3|1:1)(?![\d:])/g;
const KNOWN_ASPECT_WITH_ORIENT_RE =
  /(?<![\d:])(9:16|16:9|3:4|4:3|1:1)(\s*(?:竖屏|横屏|方形))?(?![\d:])/g;

export function normalizeAspectRatio(raw: string | undefined | null): string | undefined {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  const lower = s.toLowerCase();
  if (lower === 'follow' || lower === 'auto' || s === '跟随原视频') {
    return undefined;
  }
  const m = s.match(/(?<![\d:])(9:16|16:9|3:4|4:3|1:1|\d+:\d+)(?![\d:])/);
  return m ? m[1] : undefined;
}

export function aspectSpecFromRatio(ratioOrLabel: string | undefined | null): AspectSpec {
  const raw = String(ratioOrLabel ?? '').trim();
  const norm = normalizeAspectRatio(raw);
  if (norm && norm in ASPECT_ZH_LABELS) {
    return { ratio: norm, zh_label: ASPECT_ZH_LABELS[norm] };
  }
  if (norm) {
    return { ratio: norm, zh_label: raw.includes(norm) ? raw : norm };
  }
  return { ratio: '9:16', zh_label: raw || '9:16 竖屏' };
}

export function resolveEffectiveSpec(baseSpec: AspectSpec, overrideAspect?: string): AspectSpec {
  const norm = normalizeAspectRatio(overrideAspect);
  if (!norm) return baseSpec;
  return aspectSpecFromRatio(norm);
}

export function stripDialogueBlocks(text: string): string {
  return String(text ?? '').replace(/<d>[\s\S]*?<\/d>/g, ' ');
}

export function extractDeclaredAspects(text: string): string[] {
  const clean = stripDialogueBlocks(text);
  const found = new Set<string>();
  for (const m of clean.matchAll(KNOWN_ASPECT_RE)) {
    found.add(m[1]);
  }
  return [...found];
}

export function applyAspectOverrideToPrompt(promptText: string, overrideAspect?: string): string {
  const target = normalizeAspectRatio(overrideAspect);
  if (!target) return String(promptText ?? '');
  const targetLabel = ASPECT_ZH_LABELS[target] ?? target;
  const parts = String(promptText ?? '').split(/(<d>[\s\S]*?<\/d>)/);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i].replace(
      KNOWN_ASPECT_WITH_ORIENT_RE,
      (_full, _ratio: string, orient: string | undefined) => {
        if (orient && orient.trim()) {
          return targetLabel;
        }
        return target;
      },
    );
  }
  return parts.join('');
}

export function lookupRefJob(jobs: RefJob[], refIndex: number): RefJob | undefined {
  if (!Array.isArray(jobs) || refIndex < 1) return undefined;
  const explicit = jobs.find((j) => Number(j?.index) === refIndex);
  if (explicit) return explicit;
  return jobs[refIndex - 1];
}

export function isWhiteBgRefJob(job: RefJob | undefined | null): boolean {
  if (!job) return false;
  const tag = `${job.type ?? ''} ${job.role ?? ''} ${job.mode ?? ''}`.toLowerCase();
  if (
    /(?:white_bg|product_white_bg|white-bg|product_swap_white_edit|non_first_frame_person_edit|custom_product_direct|白底)/.test(
      tag,
    )
  ) {
    return true;
  }
  if (job.is_scene_first_frame === true) {
    return false;
  }
  const prompt = String(job.prompt ?? '');
  if (
    /(?:纯白底|纯白背景|纯白色背景|白底图|白底商品|pure\s+white\s+background|solid\s+white\s+background|white\s+background|white\s+bg)/i.test(
      prompt,
    )
  ) {
    return true;
  }
  if (job.is_scene_first_frame === false && !/(?:scene|(?<!non_)first_frame)/i.test(tag)) {
    return true;
  }
  return false;
}
