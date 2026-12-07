import fs from 'node:fs';
import http from 'node:http';
import { describe, expect, it, mock } from 'bun:test';
import {
  MOBILE_COMPACT_ROW_MAX_PX,
  estimateMobileTextWidthPx,
  formatCompactCount,
  formatCompactUsd,
} from '../src/shared/format.ts';
import type {
  AntigravityModelUsage,
  BoardSnapshot,
  PanelModelUsage,
} from '../src/shared/types.ts';
import { toPublicConfig } from '../src/shared/config.ts';
import { computeSnapshotRev, projectPanelSnapshot } from '../src/service/panel-projection.ts';
import {
  MODEL_USAGE_PANEL_INNER_MAX_PX,
  MODEL_USAGE_TOP_N,
  buildModelUsagePopTip,
  createAgModelUsageUiState,
  formatModelUsageRightText,
  formatModelUsageSubText,
  formatModelUsageToggleLabel,
  renderAgModelUsageDrawer,
  resolveModelUsageWindow,
} from '../src/panel/model-usage.ts';
import { createPopTipController, type PopTipRect } from '../src/panel/pop-tip.ts';
import { PANEL_CSS } from '../src/panel/styles.ts';
import { minifyCss } from '../scripts/build.ts';
import serverPlugin from '../plugin/index.js';

const displayCols = (text: string): number => {
  let cols = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    cols += (
      (code >= 0x2e80 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xff00 && code <= 0xffef)
    ) ? 2 : 1;
  }
  return cols;
};

class MiniClassList {
  private readonly set = new Set<string>();

  syncFrom(className: string): void {
    this.set.clear();
    for (const part of className.split(/\s+/)) {
      if (part) this.set.add(part);
    }
  }

  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
  }

  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }

  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) {
      this.set.add(token);
      return true;
    }
    this.set.delete(token);
    return false;
  }

  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class MiniElement {
  readonly tagName: string;
  readonly dataset: Record<string, string | undefined> = {};
  readonly style: Record<string, string> = {};
  readonly classList = new MiniClassList();
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Array<(e: unknown) => void>>();
  readonly children: MiniElement[] = [];
  parentNode: MiniElement | null = null;
  hidden = false;
  disabled = false;
  textContent = '';
  type = '';
  rect: PopTipRect = { left: 16, top: 180, right: 260, bottom: 224, width: 244, height: 44 };

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get firstChild(): MiniElement | null {
    return this.children[0] ?? null;
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(value: string) {
    this.attributes.set('class', value);
    this.classList.syncFrom(value);
  }

  get isConnected(): boolean {
    let cur: MiniElement | null = this;
    while (cur) {
      if (cur.tagName === 'BODY') return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild(child: MiniElement): MiniElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: MiniElement): MiniElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  replaceChildren(...nodes: MiniElement[]): void {
    for (const ch of this.children) ch.parentNode = null;
    this.children.length = 0;
    for (const node of nodes) this.appendChild(node);
  }

  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'class') this.classList.syncFrom(value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  click(): void {
    if (this.disabled) return;
    const ev = { target: this, stopPropagation: () => {} };
    for (const fn of [...(this.listeners.get('click') ?? [])]) {
      fn(ev);
    }
  }

  contains(node: unknown): boolean {
    let cur = node as MiniElement | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  matchesSelector(selector: string): boolean {
    if (selector === '[data-pq-tip]') {
      return typeof this.dataset.pqTip === 'string' && this.dataset.pqTip.length > 0;
    }
    if (selector.startsWith('.')) {
      return this.classList.contains(selector.slice(1));
    }
    const idMatch = /^\[data-pq-tip-id="(.+)"\]$/.exec(selector);
    if (idMatch) {
      const expected = idMatch[1]!.replace(/\\(.)/g, '$1');
      return this.dataset.pqTipId === expected;
    }
    const winMatch = /^\[data-pq-mu-win="(.+)"\]$/.exec(selector);
    if (winMatch) {
      return this.dataset.pqMuWin === winMatch[1];
    }
    return false;
  }

  closest(selector: string): MiniElement | null {
    let cur: MiniElement | null = this;
    while (cur) {
      if (cur.matchesSelector(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelector(selector: string): MiniElement | null {
    for (const child of this.children) {
      if (child.matchesSelector(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniElement): void => {
      for (const child of node.children) {
        if (child.matchesSelector(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  getBoundingClientRect(): PopTipRect {
    return { ...this.rect };
  }
}

const createMiniDom = (viewport = { width: 360, height: 640 }) => {
  const body = new MiniElement('body');
  const root = new MiniElement('div');
  body.appendChild(root);

  const docListeners = new Map<string, Array<(e: unknown) => void>>();
  const winListeners = new Map<string, Array<(e: unknown) => void>>();
  const add = (map: Map<string, Array<(e: unknown) => void>>, type: string, fn: (e: unknown) => void) => {
    const list = map.get(type) ?? [];
    list.push(fn);
    map.set(type, list);
  };
  const remove = (map: Map<string, Array<(e: unknown) => void>>, type: string, fn: (e: unknown) => void) => {
    const list = map.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  };

  const doc = {
    body,
    createElement: (tag: string) => new MiniElement(tag),
    addEventListener: (type: string, fn: (e: unknown) => void) => add(docListeners, type, fn),
    removeEventListener: (type: string, fn: (e: unknown) => void) => remove(docListeners, type, fn),
    dispatch: (type: string, event: Record<string, unknown>) => {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
    },
  };

  const win = {
    innerWidth: viewport.width,
    innerHeight: viewport.height,
    addEventListener: (type: string, fn: (e: unknown) => void) => add(winListeners, type, fn),
    removeEventListener: (type: string, fn: (e: unknown) => void) => remove(winListeners, type, fn),
    dispatch: (type: string, event: Record<string, unknown> = {}) => {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn(event);
    },
  };

  return { body, root, doc, win };
};

const SAMPLE_USAGE_24H: AntigravityModelUsage[] = [
  { model: 'claude-opus-4-6-thinking', requests: 450, success_calls: 448, failure_calls: 2, total_tokens: 115_000_000, cost: 37.5, cache_hit_rate: 95.1, cache_saved_cost: 120.4 },
  { model: 'gemini-3.1-pro-preview', requests: 180, success_calls: 180, failure_calls: 0, total_tokens: 42_000_000, cost: 11.8, cache_hit_rate: 84.2, cache_saved_cost: 28.1 },
  { model: 'claude-sonnet-4-5', requests: 65, success_calls: 64, failure_calls: 1, total_tokens: 14_500_000, cost: 4.2, cache_hit_rate: 79.0, cache_saved_cost: 9.6 },
  { model: 'gemini-2.5-pro', requests: 25, success_calls: 25, failure_calls: 0, total_tokens: 6_200_000, cost: 1.9, cache_hit_rate: 62.5, cache_saved_cost: 0 },
  { model: 'gemini-3-flash-preview', requests: 12, success_calls: 12, failure_calls: 0, total_tokens: 2_100_000, cost: 0.45, cache_hit_rate: null },
  { model: 'gemini-3.1-flash-lite-preview', requests: 5, success_calls: 5, failure_calls: 0, total_tokens: 800_000, cost: 0.12, cache_hit_rate: 0 },
  { model: 'claude-haiku-4-5-20251001', requests: 2, success_calls: 2, failure_calls: 0, total_tokens: 210_000, cost: 0.04 },
];

const SAMPLE_USAGE_ALL: AntigravityModelUsage[] = [
  { model: 'claude-opus-4-6-thinking', requests: 4500, success_calls: 4470, failure_calls: 30, total_tokens: 1_150_000_000, cost: 375, cache_hit_rate: 95.0, cache_saved_cost: 1240.5 },
  { model: 'gemini-3.1-pro-preview', requests: 1800, success_calls: 1790, failure_calls: 10, total_tokens: 420_000_000, cost: 118, cache_hit_rate: 86.4, cache_saved_cost: 280.2 },
  { model: 'claude-sonnet-4-5', requests: 650, success_calls: 645, failure_calls: 5, total_tokens: 145_000_000, cost: 42, cache_hit_rate: 81.2, cache_saved_cost: 96.4 },
  { model: 'gemini-2.5-pro', requests: 250, success_calls: 248, failure_calls: 2, total_tokens: 62_000_000, cost: 19, cache_hit_rate: 70.0, cache_saved_cost: 24.0 },
  { model: 'gemini-3-flash-preview', requests: 120, success_calls: 120, failure_calls: 0, total_tokens: 21_000_000, cost: 4.5, cache_hit_rate: 55.3, cache_saved_cost: 5.2 },
  { model: 'gemini-3.1-flash-lite-preview', requests: 45, success_calls: 45, failure_calls: 0, total_tokens: 8_000_000, cost: 1.2, cache_hit_rate: 41.0, cache_saved_cost: 1.1 },
  { model: 'claude-haiku-4-5-20251001', requests: 18, success_calls: 18, failure_calls: 0, total_tokens: 2_100_000, cost: 0.4 },
  { model: 'argon-experimental-very-long-model-name-2026', requests: 4, success_calls: 4, failure_calls: 0, total_tokens: 300_000, cost: 0.08 },
];

const makeSnapshot = (opts: {
  modelUsage?: AntigravityModelUsage[];
  modelUsage24h?: AntigravityModelUsage[];
  aisUsedRequests?: number;
} = {}): BoardSnapshot => {
  const nowMs = 1_764_300_000_000;
  return {
    generated_at_ms: nowMs,
    refresh_interval_seconds: 15,
    antigravity: {
      online: true,
      status: 'online',
      cpamp_status: 'ok',
      updated_at_ms: nowMs,
      summary: {
        active_accounts: 1,
        tier_counts: { Ultra: 1 },
        total_requests: 7387,
        total_tokens: 1_808_400_000,
        total_cost: 560.18,
        weighted_success_rate: 99.4,
        weighted_cache_hit_rate: 91.2,
        weighted_cache_hit_rate_24h: 93.4,
        total_cache_saved_cost: 1647.4,
        window_averages: [],
        ...(opts.modelUsage !== undefined ? { model_usage: structuredClone(opts.modelUsage) } : {}),
        ...(opts.modelUsage24h !== undefined ? { model_usage_24h: structuredClone(opts.modelUsage24h) } : {}),
      },
      accounts: [
        {
          id: 'ag-1',
          code_name: 'Account-Alpha',
          tier: 'Ultra',
          status: 'available',
          status_label: '可用',
          has_history: true,
          windows: [
            {
              key: 'gemini_5h',
              label: 'Gemini 5h',
              group: 'gemini',
              duration_seconds: 18_000,
              remaining_percent: 84,
              used_percent: 16,
              reset_at_ms: nowMs + 7_200_000,
              observed_at_ms: nowMs - 30_000,
              stale: false,
              has_current_usage: true,
              current_requests: 12,
              current_tokens: 120_000,
              current_cost: 1.45,
              has_forecast: false,
              forecast_tokens: 0,
              forecast_cost: 0,
            },
          ],
        },
      ],
    },
    aistudio: {
      online: true,
      status: 'online',
      updated_at_ms: nowMs,
      service_state: 'ready',
      service_ready: true,
      active_requests: 0,
      cycle_start_ms: nowMs - 3_600_000,
      next_reset_ms: nowMs + 14_400_000,
      reset_rule_note: 'Daily 16:00',
      tier_counts: { Pro: 10 },
      account_counts: {
        enabled: 10,
        ready: 10,
        busy: 0,
        cooldown: 0,
        auth_required: 0,
        unavailable: 0,
      },
      playground: {
        requests: 145,
        succeeded: 145,
        failed: 0,
        canceled: 0,
        rate_limited: 0,
        success_rate: 100,
        input_tokens: 1_000_000,
        reply_tokens: 500_000,
        total_tokens: 1_500_000,
        first_event_avg_ms: 320,
        first_event_p50_ms: 300,
        first_event_p95_ms: 520,
        active_cooldowns: 0,
      },
      models: [
        {
          id: 'gemini-4-neon',
          label: 'Gemini 4 Neon',
          eligible_tiers: ['Pro', 'Ultra'],
          eligible_accounts: 10,
          available_accounts: 10,
          cooling_accounts: 0,
          exhausted_accounts: 0,
          unavailable_accounts: 0,
          limit_requests: 1100,
          used_requests: opts.aisUsedRequests ?? 145,
          effective_remaining_requests: 955,
          limit_tokens: 150_000_000,
          used_tokens: 24_000_000,
          effective_remaining_tokens: 126_000_000,
          effective_percent: 86.8,
        },
        {
          id: 'gemini-nano-banana-2.1',
          label: 'Nano Banana 2.1',
          category: 'image',
          eligible_tiers: ['Pro', 'Ultra'],
          eligible_accounts: 10,
          available_accounts: 10,
          cooling_accounts: 0,
          exhausted_accounts: 0,
          unavailable_accounts: 0,
          limit_requests: 1100,
          used_requests: 0,
          effective_remaining_requests: 1100,
          limit_tokens: 0,
          used_tokens: 0,
          effective_remaining_tokens: 0,
          effective_percent: 100,
        },
      ],
    },
  };
};

describe('server DTO projection for AGY model_usage & rev determinism', () => {
  it('projects lean PanelModelUsage on summary only (even for single-account) and strips call status & non-positive saved cost', () => {
    const snap = makeSnapshot({
      modelUsage: SAMPLE_USAGE_ALL,
      modelUsage24h: SAMPLE_USAGE_24H,
    });
    const projected = projectPanelSnapshot(snap, { showAis: false });
    const summary = projected.antigravity.summary;

    expect(summary.model_usage_24h).toHaveLength(7);
    expect(summary.model_usage).toHaveLength(8);
    expect('model_usage' in projected.antigravity.accounts[0]!).toBe(false);
    expect('model_usage_24h' in projected.antigravity.accounts[0]!).toBe(false);

    const first = summary.model_usage_24h![0]!;
    expect(first).toEqual({
      model: 'claude-opus-4-6-thinking',
      requests: 450,
      total_tokens: 115_000_000,
      cost: 37.5,
      cache_hit_rate: 95.1,
      cache_saved_cost: 120.4,
    });
    expect('success_calls' in first).toBe(false);
    expect('failure_calls' in first).toBe(false);

    // cache_saved_cost <= 0 is omitted
    const fourth = summary.model_usage_24h![3]!;
    expect(fourth.cache_hit_rate).toBe(62.5);
    expect('cache_saved_cost' in fourth).toBe(false);

    // cache_hit_rate: null is omitted; finite 0 is preserved
    expect('cache_hit_rate' in summary.model_usage_24h![4]!).toBe(false);
    expect(summary.model_usage_24h![5]!.cache_hit_rate).toBe(0);
  });

  it('omits model_usage fields on legacy boards or empty arrays and keeps rev stable across stripped fields', () => {
    const pubCfg = toPublicConfig({ url: 'http://127.0.0.1:18380', passcode: '', showAis: false, compactQuota: true });

    const legacyProjected = projectPanelSnapshot(makeSnapshot(), pubCfg);
    expect('model_usage' in legacyProjected.antigravity.summary).toBe(false);
    expect('model_usage_24h' in legacyProjected.antigravity.summary).toBe(false);

    const emptyProjected = projectPanelSnapshot(makeSnapshot({ modelUsage: [], modelUsage24h: [] }), pubCfg);
    expect('model_usage' in emptyProjected.antigravity.summary).toBe(false);
    expect('model_usage_24h' in emptyProjected.antigravity.summary).toBe(false);
    expect(computeSnapshotRev(legacyProjected, pubCfg)).toBe(computeSnapshotRev(emptyProjected, pubCfg));

    // Stripped success_calls/failure_calls ticks do NOT invalidate rev; request changes DO invalidate rev
    const snapA = makeSnapshot({ modelUsage: SAMPLE_USAGE_ALL, modelUsage24h: SAMPLE_USAGE_24H });
    const revA = computeSnapshotRev(projectPanelSnapshot(snapA, pubCfg), pubCfg);

    const snapStrippedTick = structuredClone(snapA);
    snapStrippedTick.antigravity.summary.model_usage_24h![0]!.success_calls = 445;
    snapStrippedTick.antigravity.summary.model_usage_24h![0]!.failure_calls = 5;
    expect(computeSnapshotRev(projectPanelSnapshot(snapStrippedTick, pubCfg), pubCfg)).toBe(revA);

    const snapReqTick = structuredClone(snapA);
    snapReqTick.antigravity.summary.model_usage_24h![0]!.requests = 455;
    expect(computeSnapshotRev(projectPanelSnapshot(snapReqTick, pubCfg), pubCfg)).not.toBe(revA);
  });
});

describe('panel AGY model usage drawer, 15s polling preservation, pop-tip & <286px width guard', () => {
  it('hides cleanly when model usage is absent or empty (legacy board compatibility)', () => {
    const { doc } = createMiniDom();
    const state = createAgModelUsageUiState();
    expect(renderAgModelUsageDrawer({ active_accounts: 1 }, state, { doc: doc as unknown as Document })).toBeNull();
    expect(renderAgModelUsageDrawer({ active_accounts: 1, model_usage: [], model_usage_24h: [] }, state, { doc: doc as unknown as Document })).toBeNull();
  });

  it('defaults collapsed, expands to 24h Top 5, switches to cumulative & tail, and preserves state + pop-tip across 15s re-render', () => {
    let clockMs = 5_000;
    const { body, root, doc, win } = createMiniDom({ width: 360, height: 640 });
    const popTip = createPopTipController({
      doc: doc as unknown as Document,
      win: win as unknown as Window,
      now: () => clockMs,
      raf: (cb) => cb(),
    });

    const state = createAgModelUsageUiState();
    const snap1 = projectPanelSnapshot(makeSnapshot({
      modelUsage: SAMPLE_USAGE_ALL,
      modelUsage24h: SAMPLE_USAGE_24H,
    }), { showAis: false });

    const drawer1 = renderAgModelUsageDrawer(snap1.antigravity.summary, state, {
      doc: doc as unknown as Document,
      onHideTip: () => popTip.hide(),
    }) as unknown as MiniElement;
    expect(drawer1).not.toBeNull();
    root.appendChild(drawer1);

    // Default collapsed: zero first-screen height pressure
    const toggleBtn = drawer1.querySelector('.pq-mu-toggle')!;
    const drawerBody = drawer1.querySelector('.pq-mu-body')!;
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(drawerBody.hidden).toBe(true);
    expect(toggleBtn.querySelector('.pq-full-toggle-text')?.textContent).toBe('模型调用分布 · 24h 739 / 累计 7.4K');

    // Expand -> defaults to 24h Top 5 + expand remaining 2 models button
    toggleBtn.click();
    expect(state.expanded).toBe(true);
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(drawerBody.hidden).toBe(false);
    expect(drawerBody.querySelectorAll('.pq-mu-row')).toHaveLength(MODEL_USAGE_TOP_N);
    expect(drawerBody.querySelector('[data-pq-mu-win="24h"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(drawerBody.querySelector('.pq-mu-more-btn')?.textContent).toBe('展开其余 2 款 ▾');

    // Switch to cumulative ('all') -> shows Top 5 of 8 models + expand remaining 3
    drawerBody.querySelector('[data-pq-mu-win="all"]')?.click();
    expect(state.selectedWindow).toBe('all');
    expect(drawerBody.querySelector('[data-pq-mu-win="all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(drawerBody.querySelectorAll('.pq-mu-row')).toHaveLength(MODEL_USAGE_TOP_N);
    expect(drawerBody.querySelector('.pq-mu-more-btn')?.textContent).toBe('展开其余 3 款 ▾');

    // Expand long-tail -> shows all 8 models
    drawerBody.querySelector('.pq-mu-more-btn')?.click();
    expect(state.tailExpanded.all).toBe(true);
    const rowsBeforePoll = drawerBody.querySelectorAll('.pq-mu-row');
    expect(rowsBeforePoll).toHaveLength(8);
    expect(drawerBody.querySelector('.pq-mu-more-btn')?.textContent).toBe('收起其余 3 款 ▴');

    // Verify Row 1 & Row 2 formatting on #1 cumulative model
    const topRow = rowsBeforePoll[0]!;
    expect(topRow.querySelector('.pq-mu-name')?.textContent).toBe('claude-opus-4-6-thinking');
    expect(topRow.querySelector('.pq-mu-val')?.textContent).toBe('4.5K次 · 61%');
    expect(topRow.querySelector('.pq-mu-sub')?.textContent).toBe('1.15B · $375 · 缓95%');
    expect(topRow.dataset.pqTipId).toBe('ag-mu-all-claude-opus-4-6-thinking');

    // Tap topRow to pin popover tooltip
    doc.dispatch('click', { target: topRow, stopPropagation: () => {} });
    expect(popTip.isOpen()).toBe(true);
    expect(popTip.getActiveTipId()).toBe('ag-mu-all-claude-opus-4-6-thinking');
    const tipEl = body.querySelector('.pq-pop-tip')!;
    expect(tipEl.querySelector('.pq-pop-tip-body')?.textContent).toContain('调用 4,500 次');
    expect(tipEl.querySelector('.pq-pop-tip-body')?.textContent).toContain('约省 $1241');

    // Simulate 15s polling re-render with incremented requests
    const snap2Raw = makeSnapshot({ modelUsage: SAMPLE_USAGE_ALL, modelUsage24h: SAMPLE_USAGE_24H });
    snap2Raw.antigravity.summary.model_usage![0]!.requests = 4620;
    const snap2 = projectPanelSnapshot(snap2Raw, { showAis: false });

    popTip.markRenderSyncing();
    root.replaceChildren();
    const drawer2 = renderAgModelUsageDrawer(snap2.antigravity.summary, state, {
      doc: doc as unknown as Document,
      onHideTip: () => popTip.hide(),
    }) as unknown as MiniElement;
    root.appendChild(drawer2);
    popTip.syncAfterRender(root as unknown as ParentNode);

    // Preserves expanded drawer, 'all' tab, tail expansion (8 rows), and open pop-tip with live updated body!
    expect(drawer2.querySelector('.pq-mu-body')?.hidden).toBe(false);
    expect(drawer2.querySelector('[data-pq-mu-win="all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(drawer2.querySelectorAll('.pq-mu-row')).toHaveLength(8);
    expect(popTip.isOpen()).toBe(true);
    expect(popTip.getActiveTipId()).toBe('ag-mu-all-claude-opus-4-6-thinking');
    expect(tipEl.querySelector('.pq-pop-tip-body')?.textContent).toContain('调用 4,620 次');

    // Auto-fallback to 'all' when 24h is empty
    const onlyAllState = createAgModelUsageUiState();
    onlyAllState.expanded = true;
    const snapAllOnly = projectPanelSnapshot(makeSnapshot({ modelUsage: SAMPLE_USAGE_ALL, modelUsage24h: [] }), { showAis: false });
    expect(resolveModelUsageWindow(null, [], snapAllOnly.antigravity.summary.model_usage!)).toBe('all');
    expect(formatModelUsageToggleLabel([], snapAllOnly.antigravity.summary.model_usage!)).toBe('模型调用分布 · 累计 7.4K');
    const drawerAllOnly = renderAgModelUsageDrawer(snapAllOnly.antigravity.summary, onlyAllState, {
      doc: doc as unknown as Document,
    }) as unknown as MiniElement;
    expect(drawerAllOnly.querySelector('[data-pq-mu-win="all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(drawerAllOnly.querySelector('[data-pq-mu-win="24h"]')?.disabled).toBe(true);

    popTip.dispose();
  });

  it('guards 360dp <286px (card inner ~244px) two-line overflow safety, CSS calc() spacing & bundled panel/main.js', () => {
    const worstCases: Array<{ item: PanelModelUsage; total: number }> = [
      {
        item: { model: 'claude-opus-4-6-thinking', requests: 4500, total_tokens: 1_150_000_000, cost: 375, cache_hit_rate: 95.1, cache_saved_cost: 1240.5 },
        total: 7387,
      },
      {
        item: { model: 'extremely-long-experimental-model-identifier-preview-2026', requests: 99_900, total_tokens: 99_990_000_000, cost: 99_900, cache_hit_rate: 100, cache_saved_cost: 45_000 },
        total: 99_900,
      },
      {
        item: { model: 'tiny-tail-model', requests: 1, total_tokens: 12_000, cost: 0.03, cache_hit_rate: 0 },
        total: 1000,
      },
    ];

    for (const { item, total } of worstCases) {
      const rightText = formatModelUsageRightText(item, total);
      const subText = formatModelUsageSubText(item);
      // Even at conservative 14px estimator (actual panel sub/val font is ~10-11px), stays strictly < 244px & < 282px
      expect(estimateMobileTextWidthPx(rightText)).toBeLessThan(120);
      expect(estimateMobileTextWidthPx(subText)).toBeLessThan(MODEL_USAGE_PANEL_INNER_MAX_PX);
      expect(estimateMobileTextWidthPx(subText)).toBeLessThan(MOBILE_COMPACT_ROW_MAX_PX);

      const tip = buildModelUsagePopTip(item, total, 'all');
      expect(tip.id).toBe(`ag-mu-all-${item.model}`);
      expect(tip.title).toContain(item.model);
      expect(tip.text).toContain('调用');
    }

    expect(formatCompactCount(4500)).toBe('4.5K');
    expect(formatCompactCount(1000)).toBe('1K');
    expect(formatCompactUsd(375)).toBe('$375');
    expect(formatCompactUsd(12_500)).toBe('$12.5k');

    // CSS minification & overflow rules
    const minified = minifyCss(PANEL_CSS);
    expect(minified).toContain('.pq-mu-name{font-weight:600;font-size:0.82em;min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}');
    expect(minified).toContain('.pq-mu-val{flex-shrink:0;white-space:nowrap;');
    expect(minified).toContain('.pq-bar-track.is-thin{height:3.5px}');
    expect(minified).toContain('calc(var(--pq-radius) - 4px)');
    expect(minified).toContain('calc(var(--pq-radius) - 5px)');
    expect(minified).toContain('calc(100vw - 16px)');
    // Verify every calc(...) expression preserves spaces around binary + / - operators
    const calcMatches = minified.match(/calc\((?:[^()]+|\([^()]*\))+\)/g) ?? [];
    expect(calcMatches.length).toBeGreaterThan(0);
    for (const expr of calcMatches) {
      const withoutVars = expr.replace(/var\([^)]+\)/g, 'VAR');
      expect(withoutVars).not.toMatch(/[^\s][+-]|[+-][^\s]/);
    }

    // Bundled panel/main.js contains model usage drawer & pop-tip prefix
    const bundle = fs.readFileSync(new URL('../panel/main.js', import.meta.url), 'utf8');
    expect(bundle).toContain('pq-mu-row');
    expect(bundle).toContain('pq-mu-seg');
    expect(bundle).toContain('ag-mu-');
    expect(bundle).toContain('模型调用分布');
  });
});

describe('plugin/tui.tsx [m] model usage ranking, <=60 col guard & AIS used_requests', () => {
  it('cycles hidden -> 24h -> all -> hidden skipping empty lists, keeps rows <=60 cols and header <=65 cols', async () => {
    mock.module('@opencode/plugin/tui', () => ({
      Plugin: { define: (def: unknown) => def },
    }));
    mock.module('solid-js', () => ({
      For: () => null,
      Show: () => null,
      createMemo: (fn: () => unknown) => fn,
      createSignal: (v: unknown) => [() => v, () => {}],
      onCleanup: () => {},
    }));
    mock.module('@opentui/solid/jsx-dev-runtime', () => ({
      jsxDEV: () => null,
      Fragment: () => null,
    }));
    mock.module('@opentui/solid/jsx-runtime', () => ({
      jsx: () => null,
      jsxs: () => null,
      Fragment: () => null,
    }));

    const tui = await import('../plugin/tui.tsx');

    // Both present: hidden -> 24h -> all -> hidden
    const agBoth = { online: true, summary: { model_usage_24h: SAMPLE_USAGE_24H, model_usage: SAMPLE_USAGE_ALL } };
    expect(tui.cycleModelRankView('hidden', agBoth)).toBe('24h');
    expect(tui.cycleModelRankView('24h', agBoth)).toBe('all');
    expect(tui.cycleModelRankView('all', agBoth)).toBe('hidden');

    // 24h only: skips empty cumulative
    const ag24hOnly = { online: true, summary: { model_usage_24h: SAMPLE_USAGE_24H, model_usage: [] } };
    expect(tui.cycleModelRankView('hidden', ag24hOnly)).toBe('24h');
    expect(tui.cycleModelRankView('24h', ag24hOnly)).toBe('hidden');

    // Cumulative only: skips empty 24h
    const agAllOnly = { online: true, summary: { model_usage_24h: [], model_usage: SAMPLE_USAGE_ALL } };
    expect(tui.cycleModelRankView('hidden', agAllOnly)).toBe('all');
    expect(tui.cycleModelRankView('all', agAllOnly)).toBe('hidden');
    expect(tui.resolveModelRankView('24h', agAllOnly)).toBe('all');

    // Legacy / empty: stays hidden
    const agLegacy = { online: true, summary: { active_accounts: 1 } };
    expect(tui.cycleModelRankView('hidden', agLegacy)).toBe('hidden');
    expect(tui.resolveModelRankView('24h', agLegacy)).toBe('hidden');

    // Row width strictly <= 60 display columns even for extreme model names and huge metrics
    const header24h = tui.formatModelUsageHeader('24h', SAMPLE_USAGE_24H);
    expect(header24h).toContain('近24h');
    expect(displayCols(header24h)).toBeLessThanOrEqual(60);

    const totalAll = SAMPLE_USAGE_ALL.reduce((acc, m) => acc + m.requests, 0);
    for (let i = 0; i < Math.min(5, SAMPLE_USAGE_ALL.length); i += 1) {
      const line = tui.formatModelUsageRow(SAMPLE_USAGE_ALL[i]!, totalAll, i + 1);
      expect(displayCols(line)).toBeLessThanOrEqual(60);
    }

    const extremeLine = tui.formatModelUsageRow(
      {
        model: 'extremely-long-experimental-claude-opus-thinking-model-2026',
        requests: 99_900,
        total_tokens: 12_340_000_000,
        cost: 99_900,
        cache_hit_rate: 100,
      },
      99_900,
      5,
    );
    expect(displayCols(extremeLine)).toBeLessThanOrEqual(60);

    // formatAgDialogHeader unchanged & <= 65 display columns
    const headerStr = tui.formatAgDialogHeader({
      online: true,
      summary: {
        active_accounts: 1,
        weighted_cache_hit_rate: 89.8,
        weighted_cache_hit_rate_24h: 93.2,
        model_usage: SAMPLE_USAGE_ALL,
        model_usage_24h: SAMPLE_USAGE_24H,
      },
      accounts: [{ id: 'a1', code_name: 'A1', cache_hit_rate: 89.8, cache_hit_rate_24h: 93.2, cache_saved_cost: 20_100, windows: [] }],
    });
    expect(headerStr).toBe('Antigravity (1号在线 · 缓存 89.8% · 24h 93.2% · 省$20.1k)');
    expect(displayCols(headerStr)).toBeLessThanOrEqual(65);

    // AIS dialog rem text with and without used_requests
    const usedTextRem = tui.formatAisDialogRemText({
      id: 'gemini-4-neon',
      label: 'Gemini 4 Neon',
      eligible_accounts: 13,
      available_accounts: 13,
      limit_requests: 1100,
      used_requests: 145,
      effective_remaining_requests: 955,
      limit_tokens: 150_000_000,
      effective_remaining_tokens: 120_000_000,
      effective_percent: 86.8,
    });
    expect(usedTextRem).toBe('用145 剩955次/120M');
    // Worst-case TUI AIS row display cols with 28-col ID padding + used_requests stays <= 76 cols (fits 80-col terminal)
    const worstAisRowCols = 2 + 28 + 1 + 10 + 6 + 8 + 1 + displayCols(usedTextRem);
    expect(worstAisRowCols).toBeLessThanOrEqual(76);

    expect(tui.formatAisDialogRemText({
      id: 'gemini-3.1-flash-lite-image',
      label: 'Nano Banana 2 Lite',
      eligible_accounts: 13,
      available_accounts: 13,
      limit_requests: 1100,
      used_requests: 145,
      effective_remaining_requests: 955,
      limit_tokens: 0,
      effective_remaining_tokens: 0,
      effective_percent: 86.8,
    })).toBe('用145 剩955次');

    expect(tui.formatAisDialogRemText({
      id: 'gemini-4-neon',
      label: 'Gemini 4 Neon',
      eligible_accounts: 13,
      available_accounts: 13,
      limit_requests: 1100,
      used_requests: 0,
      effective_remaining_requests: 1100,
      limit_tokens: 150_000_000,
      effective_remaining_tokens: 150_000_000,
      effective_percent: 100,
    })).toBe('剩1100次/150M');

    // Verify source invariants: [m] keybinding + footer hint + FooterBadge untouched
    const src = fs.readFileSync(new URL('../plugin/tui.tsx', import.meta.url), 'utf8');
    expect(src).toContain('pool-quota.dialog.cycle-models');
    expect(src).toContain('[m] 模型');
    const footerSlice = src.slice(src.indexOf('const FooterBadge'));
    expect(footerSlice).not.toContain('model_usage');
    expect(footerSlice).not.toContain('cache_hit_rate');
  });
});

describe('plugin/index.js pool_quota model_usage, used_requests & legacy fallback', () => {
  const callPoolQuota = async (snap: BoardSnapshot, input: Record<string, unknown>) => {
    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/api/snapshot')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(snap));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      let registeredTool: {
        execute: (args: Record<string, unknown>, ctx?: unknown) => Promise<{ content: string }>;
      } | null = null;
      await serverPlugin.setup({
        options: { url: `http://127.0.0.1:${port}`, showAis: true },
        tool: {
          transform: async (fn: (editor: { add: (tool: typeof registeredTool) => void }) => void) => {
            fn({ add: (tool) => { registeredTool = tool; } });
          },
        },
      });
      const res = await registeredTool!.execute({ ...input, refresh: true });
      return JSON.parse(res.content) as Record<string, unknown>;
    } finally {
      server.close();
    }
  };

  it('keeps all 7 card bindings intact and includes model_usage_24h, model_usage & aistudio used_requests by default', async () => {
    const snap = makeSnapshot({
      modelUsage: SAMPLE_USAGE_ALL,
      modelUsage24h: SAMPLE_USAGE_24H,
      aisUsedRequests: 145,
    });
    const out = await callPoolQuota(snap, { scope: 'all' });

    for (const key of ['pool_label', 'summary', 'status_badge', 'ag_5h', 'ag_weekly', 'ais_summary', 'next_reset']) {
      expect(typeof out[key]).toBe('string');
    }

    const ag = out.antigravity as {
      model_usage_24h?: Array<Record<string, unknown>>;
      model_usage?: Array<Record<string, unknown>>;
    };
    expect(ag.model_usage_24h).toHaveLength(7);
    expect(ag.model_usage).toHaveLength(8);
    expect(ag.model_usage_24h![0]).toEqual({
      model: 'claude-opus-4-6-thinking',
      requests: 450,
      total_tokens: 115_000_000,
      cost: 37.5,
      cache_hit_rate: 95.1,
      cache_saved_cost: 120.4,
    });

    const ais = out.aistudio as {
      models?: Array<{ id: string; used_requests: number; remaining_requests: number }>;
    };
    expect(ais.models).toHaveLength(2);
    expect(ais.models![0]!.used_requests).toBe(145);
    expect(ais.models![0]!.remaining_requests).toBe(955);
    expect(ais.models![1]!.used_requests).toBe(0);
  });

  it('respects include_models: false and smoothly omits model_usage on legacy boards', async () => {
    const snap = makeSnapshot({
      modelUsage: SAMPLE_USAGE_ALL,
      modelUsage24h: SAMPLE_USAGE_24H,
    });
    const noModelsOut = await callPoolQuota(snap, { scope: 'all', include_models: false });
    const agNo = noModelsOut.antigravity as Record<string, unknown>;
    const aisNo = noModelsOut.aistudio as Record<string, unknown>;
    expect('model_usage_24h' in agNo).toBe(false);
    expect('model_usage' in agNo).toBe(false);
    expect('models' in aisNo).toBe(false);

    // Legacy board without model_usage / model_usage_24h
    const legacyOut = await callPoolQuota(makeSnapshot(), { scope: 'all', include_models: true });
    const agLegacy = legacyOut.antigravity as Record<string, unknown>;
    expect('model_usage_24h' in agLegacy).toBe(false);
    expect('model_usage' in agLegacy).toBe(false);
  });
});
