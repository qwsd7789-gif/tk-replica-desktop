import type { ProjectRecord } from '../main/services/projectStore';

export type StudioStatus = 'draft' | 'queued' | 'running' | 'review' | 'paused' | 'failed' | 'completed';
export const statusLabel: Record<StudioStatus, string> = {
  draft: '草稿', queued: '排队中', running: '制作中', review: '待确认',
  paused: '已暂停', failed: '生成失败', completed: '已完成',
};

export function missingSegments(p: Pick<ProjectRecord, 'cloudOutput' | 'generatedSegVideos'>): number[] {
  const bundle = p.cloudOutput?.storyboard_bundle as { segments?: Array<{ segment_index?: number; index?: number }> } | undefined;
  if (!Array.isArray(bundle?.segments)) return [];
  return bundle.segments.map((seg, i) => Number(seg.segment_index ?? seg.index ?? i + 1))
    .filter(index => !p.generatedSegVideos?.[index]);
}

export function studioStatus(p: ProjectRecord, live?: 'queued' | 'running'): StudioStatus {
  if (live) return live;
  if (p.status === 'failed') return 'failed';
  if (p.status === 'paused' && (p.awaitingReview ?? (!p.refsApprovedForVideo &&
    p.completedSteps.includes(2) && !Object.keys(p.generatedSegVideos).length))) return 'review';
  if (p.status === 'paused' || p.status === 'running') return 'paused';
  if (p.finalVideoPath || p.status === 'completed') return missingSegments(p).length ? 'draft' : 'completed';
  return 'draft';
}

export function syncSelection(selected: Set<string>, visible: string[], selectAll = false): void {
  const valid = new Set(visible);
  for (const id of selected) if (!valid.has(id)) selected.delete(id);
  if (selectAll) for (const id of valid) selected.add(id);
}

export function analysisCost(durations: number[]): number {
  return durations.reduce((sum, seconds) => sum + 5 + 3 * Math.ceil(Math.max(0, seconds - 30) / 15), 0);
}

export function shouldKeepRequestId(error: string): boolean {
  return !error.includes('生成失败（积分已自动退回）');
}
