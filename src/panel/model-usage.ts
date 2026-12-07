import {
  clampPercent,
  formatCompactCount,
  formatCompactUsd,
  formatPercent,
  formatTokens,
  formatUsd,
} from '../shared/format.ts';
import type { PanelAntigravityPool, PanelModelUsage } from '../shared/types.ts';
import { bindPopTip, type PopTipOptions } from './pop-tip.ts';

export type ModelUsageWindow = '24h' | 'all';

export interface AgModelUsageUiState {
  expanded: boolean;
  selectedWindow: ModelUsageWindow | null;
  tailExpanded: Record<ModelUsageWindow, boolean>;
}

export const MODEL_USAGE_TOP_N = 5;
export const MODEL_USAGE_PANEL_INNER_MAX_PX = 244;

export const createAgModelUsageUiState = (): AgModelUsageUiState => ({
  expanded: false,
  selectedWindow: null,
  tailExpanded: { '24h': false, all: false },
});

export const normalizeModelUsageList = (
  list: PanelModelUsage[] | undefined,
): PanelModelUsage[] => {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out: PanelModelUsage[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const model = typeof item.model === 'string' ? item.model.trim() : '';
    if (!model) continue;
    if (typeof item.requests !== 'number' || !Number.isFinite(item.requests) || item.requests <= 0) {
      continue;
    }
    out.push({
      model,
      requests: Math.round(item.requests),
      total_tokens: typeof item.total_tokens === 'number' && Number.isFinite(item.total_tokens) && item.total_tokens > 0
        ? Math.round(item.total_tokens)
        : 0,
      cost: typeof item.cost === 'number' && Number.isFinite(item.cost) && item.cost > 0
        ? item.cost
        : 0,
      ...(typeof item.cache_hit_rate === 'number' && Number.isFinite(item.cache_hit_rate)
        ? { cache_hit_rate: item.cache_hit_rate }
        : {}),
      ...(typeof item.cache_saved_cost === 'number' && Number.isFinite(item.cache_saved_cost) && item.cache_saved_cost > 0
        ? { cache_saved_cost: item.cache_saved_cost }
        : {}),
    });
  }
  return out;
};

export const sumModelUsageRequests = (list: PanelModelUsage[]): number => (
  list.reduce((acc, item) => acc + item.requests, 0)
);

export const resolveModelUsageWindow = (
  preferred: ModelUsageWindow | null,
  list24h: PanelModelUsage[],
  listAll: PanelModelUsage[],
): ModelUsageWindow | null => {
  const has24h = list24h.length > 0;
  const hasAll = listAll.length > 0;
  if (!has24h && !hasAll) return null;
  if (preferred === '24h' && has24h) return '24h';
  if (preferred === 'all' && hasAll) return 'all';
  return has24h ? '24h' : 'all';
};

export const formatModelUsageToggleLabel = (
  list24h: PanelModelUsage[],
  listAll: PanelModelUsage[],
): string => {
  const has24h = list24h.length > 0;
  const hasAll = listAll.length > 0;
  const total24h = sumModelUsageRequests(list24h);
  const totalAll = sumModelUsageRequests(listAll);
  if (has24h && hasAll) {
    return `模型调用分布 · 24h ${formatCompactCount(total24h)} / 累计 ${formatCompactCount(totalAll)}`;
  }
  if (has24h) {
    return `模型调用分布 · 24h ${formatCompactCount(total24h)}`;
  }
  return `模型调用分布 · 累计 ${formatCompactCount(totalAll)}`;
};

export const formatModelUsageShare = (requests: number, totalRequests: number): string => {
  if (!Number.isFinite(requests) || requests <= 0 || !Number.isFinite(totalRequests) || totalRequests <= 0) {
    return '0%';
  }
  const pct = clampPercent((requests / totalRequests) * 100);
  if (pct > 0 && pct < 1) return '<1%';
  return `${Math.round(pct)}%`;
};

export const formatModelUsageRightText = (
  item: Pick<PanelModelUsage, 'requests'>,
  totalRequests: number,
): string => `${formatCompactCount(item.requests)}次 · ${formatModelUsageShare(item.requests, totalRequests)}`;

export const formatModelUsageSubText = (
  item: Pick<PanelModelUsage, 'total_tokens' | 'cost' | 'cache_hit_rate'>,
): string => {
  const parts: string[] = [];
  if (item.total_tokens > 0) {
    parts.push(formatTokens(item.total_tokens));
  }
  if (item.cost > 0) {
    parts.push(formatCompactUsd(item.cost));
  }
  if (typeof item.cache_hit_rate === 'number' && Number.isFinite(item.cache_hit_rate)) {
    parts.push(`缓${Math.round(clampPercent(item.cache_hit_rate))}%`);
  }
  return parts.join(' · ') || '暂无费用明细';
};

export const buildModelUsagePopTip = (
  item: PanelModelUsage,
  totalRequests: number,
  win: ModelUsageWindow,
): PopTipOptions => {
  const sharePct = totalRequests > 0 ? clampPercent((item.requests / totalRequests) * 100) : 0;
  const parts: string[] = [
    `调用 ${item.requests.toLocaleString('en-US')} 次（占比 ${formatPercent(sharePct)}）`,
  ];
  if (item.total_tokens > 0) {
    parts.push(`Token ${formatTokens(item.total_tokens)}`);
  }
  if (item.cost > 0) {
    parts.push(`价值 ${formatUsd(item.cost)}`);
  }
  if (typeof item.cache_hit_rate === 'number' && Number.isFinite(item.cache_hit_rate)) {
    parts.push(`缓存命中 ${formatPercent(item.cache_hit_rate)}`);
  }
  if (typeof item.cache_saved_cost === 'number' && Number.isFinite(item.cache_saved_cost) && item.cache_saved_cost > 0) {
    parts.push(`约省 ${formatUsd(item.cache_saved_cost)}`);
  }
  return {
    id: `ag-mu-${win}-${item.model}`,
    title: `${item.model}（${win === '24h' ? '近 24h' : '累计'}）`,
    text: parts.join(' · '),
  };
};

export const modelFamilyColorVar = (modelName: string): string => {
  const lower = modelName.toLowerCase();
  if (lower.includes('claude')) return 'var(--pq-series-claude)';
  if (lower.includes('argon')) return 'var(--pq-series-argon)';
  if (lower.includes('gemini')) return 'var(--pq-series-gemini)';
  return 'var(--pq-full-bar)';
};

export interface RenderAgModelUsageOptions {
  doc?: Document;
  onHideTip?: () => void;
}

const replaceNodeChildren = (parent: HTMLElement, ...children: HTMLElement[]): void => {
  if (typeof parent.replaceChildren === 'function') {
    parent.replaceChildren(...children);
    return;
  }
  while (parent.firstChild) {
    parent.removeChild(parent.firstChild);
  }
  for (const child of children) {
    parent.appendChild(child);
  }
};

export const renderAgModelUsageDrawer = (
  summary: PanelAntigravityPool['summary'] | undefined,
  state: AgModelUsageUiState,
  options: RenderAgModelUsageOptions = {},
): HTMLElement | null => {
  const list24h = normalizeModelUsageList(summary?.model_usage_24h);
  const listAll = normalizeModelUsageList(summary?.model_usage);
  const initialWin = resolveModelUsageWindow(state.selectedWindow, list24h, listAll);
  if (!initialWin) return null;

  const doc = options.doc ?? document;
  const mk = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
  ): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const group = mk('div', 'pq-full-group pq-mu-group');
  const toggleBtn = mk('button', 'pq-full-toggle pq-mu-toggle');
  toggleBtn.type = 'button';

  const left = mk('span', 'pq-full-toggle-left');
  const dot = mk('span', 'pq-fam-dot');
  dot.style.background = 'var(--pq-series-claude)';
  left.appendChild(dot);

  const labelSpan = mk('span', 'pq-full-toggle-text pq-num', formatModelUsageToggleLabel(list24h, listAll));
  left.appendChild(labelSpan);

  const chevron = mk('span', `pq-chevron${state.expanded ? ' is-open' : ''}`, '▾');
  toggleBtn.appendChild(left);
  toggleBtn.appendChild(chevron);
  toggleBtn.setAttribute('aria-expanded', String(state.expanded));

  const body = mk('div', 'pq-full-list pq-mu-body');
  body.hidden = !state.expanded;

  const renderBodyContent = (): void => {
    const activeWin = resolveModelUsageWindow(state.selectedWindow, list24h, listAll);
    if (!activeWin) {
      replaceNodeChildren(body);
      return;
    }

    const activeList = activeWin === '24h' ? list24h : listAll;
    const totalRequests = sumModelUsageRequests(activeList);

    const bar = mk('div', 'pq-mu-bar');
    const metaText = `${activeWin === '24h' ? '近 24h' : '累计'} · ${activeList.length} 款 · ${formatCompactCount(totalRequests)}次`;
    bar.appendChild(mk('span', 'pq-mu-meta pq-mono', metaText));

    const seg = mk('div', 'pq-mu-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', '统计时间窗口');

    const winDefs: Array<{ id: ModelUsageWindow; label: string; enabled: boolean }> = [
      { id: '24h', label: '24h', enabled: list24h.length > 0 },
      { id: 'all', label: '累计', enabled: listAll.length > 0 },
    ];
    for (const def of winDefs) {
      const btn = mk('button', `pq-mu-seg-btn${activeWin === def.id ? ' is-active' : ''}`, def.label);
      btn.type = 'button';
      btn.disabled = !def.enabled;
      btn.dataset.pqMuWin = def.id;
      btn.setAttribute('aria-pressed', String(activeWin === def.id));
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!def.enabled || activeWin === def.id) return;
        state.selectedWindow = def.id;
        options.onHideTip?.();
        renderBodyContent();
      });
      seg.appendChild(btn);
    }
    bar.appendChild(seg);

    const listEl = mk('div', 'pq-mu-list');
    const isTailOpen = state.tailExpanded[activeWin];
    const visibleItems = isTailOpen ? activeList : activeList.slice(0, MODEL_USAGE_TOP_N);

    for (const item of visibleItems) {
      const sharePct = totalRequests > 0 ? clampPercent((item.requests / totalRequests) * 100) : 0;
      const barWidth = sharePct > 0 ? Math.max(2, sharePct) : 0;

      const row = mk('div', 'pq-mu-row');
      bindPopTip(row, buildModelUsagePopTip(item, totalRequests, activeWin));

      const top = mk('div', 'pq-mu-top');
      top.appendChild(mk('span', 'pq-mu-name', item.model));
      top.appendChild(mk('span', 'pq-mu-val pq-mono', formatModelUsageRightText(item, totalRequests)));
      row.appendChild(top);

      const track = mk('div', 'pq-bar-track is-thin');
      const fill = mk('div', 'pq-bar-fill');
      fill.style.width = `${barWidth.toFixed(1)}%`;
      fill.style.background = modelFamilyColorVar(item.model);
      track.appendChild(fill);
      row.appendChild(track);

      row.appendChild(mk('div', 'pq-mu-sub pq-mono', formatModelUsageSubText(item)));
      listEl.appendChild(row);
    }

    const children: HTMLElement[] = [bar, listEl];

    const hiddenCount = activeList.length - MODEL_USAGE_TOP_N;
    if (hiddenCount > 0) {
      const moreBtn = mk(
        'button',
        'pq-mu-more-btn pq-num',
        isTailOpen ? `收起其余 ${hiddenCount} 款 ▴` : `展开其余 ${hiddenCount} 款 ▾`,
      );
      moreBtn.type = 'button';
      moreBtn.setAttribute('aria-expanded', String(isTailOpen));
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.tailExpanded[activeWin] = !state.tailExpanded[activeWin];
        options.onHideTip?.();
        renderBodyContent();
      });
      children.push(moreBtn);
    }

    replaceNodeChildren(body, ...children);
  };

  if (state.expanded) {
    renderBodyContent();
  }

  toggleBtn.addEventListener('click', () => {
    state.expanded = !state.expanded;
    body.hidden = !state.expanded;
    chevron.classList.toggle('is-open', state.expanded);
    toggleBtn.setAttribute('aria-expanded', String(state.expanded));
    if (state.expanded) {
      renderBodyContent();
    } else {
      options.onHideTip?.();
    }
  });

  group.appendChild(toggleBtn);
  group.appendChild(body);
  return group;
};
