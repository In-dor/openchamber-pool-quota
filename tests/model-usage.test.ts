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
import {
  PANEL_MODEL_USAGE_MAX_ITEMS,
  computeSnapshotRev,
  projectPanelSnapshot,
} from '../src/service/panel-projection.ts';
import {
  MODEL_USAGE_PANEL_INNER_MAX_PX,
  MODEL_USAGE_TOP_N,
  MODEL_USAGE_WINDOW_ORDER,
  buildModelUsagePopTip,
  countModelUsageModels,
  createAgModelUsageUiState,
  extractModelUsageWindows,
  formatModelUsageEmptyText,
  formatModelUsageRightText,
  formatModelUsageSubText,
  formatModelUsageToggleLabel,
  formatModelUsageWindowLabel,
  renderAgModelUsageDrawer,
  resolveModelUsageWindow,
  type ModelUsageWindows,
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

const SAMPLE_USAGE_5H: AntigravityModelUsage[] = [
  { model: 'claude-opus-4-6-thinking', requests: 88, success_calls: 88, failure_calls: 0, total_tokens: 24_000_000, cost: 7.8, cache_hit_rate: 96.2, cache_saved_cost: 26.4 },
  { model: 'gemini-3.1-pro-preview', requests: 34, success_calls: 34, failure_calls: 0, total_tokens: 8_200_000, cost: 2.1, cache_hit_rate: 86.0, cache_saved_cost: 5.5 },
  { model: 'claude-sonnet-4-5', requests: 12, success_calls: 12, failure_calls: 0, total_tokens: 2_600_000, cost: 0.78, cache_hit_rate: 80.5, cache_saved_cost: 1.9 },
];

const SAMPLE_USAGE_24H: AntigravityModelUsage[] = [
  { model: 'claude-opus-4-6-thinking', requests: 450, success_calls: 448, failure_calls: 2, total_tokens: 115_000_000, cost: 37.5, cache_hit_rate: 95.1, cache_saved_cost: 120.4 },
  { model: 'gemini-3.1-pro-preview', requests: 180, success_calls: 180, failure_calls: 0, total_tokens: 42_000_000, cost: 11.8, cache_hit_rate: 84.2, cache_saved_cost: 28.1 },
  { model: 'claude-sonnet-4-5', requests: 65, success_calls: 64, failure_calls: 1, total_tokens: 14_500_000, cost: 4.2, cache_hit_rate: 79.0, cache_saved_cost: 9.6 },
  { model: 'gemini-2.5-pro', requests: 25, success_calls: 25, failure_calls: 0, total_tokens: 6_200_000, cost: 1.9, cache_hit_rate: 62.5, cache_saved_cost: 0 },
  { model: 'gemini-3-flash-preview', requests: 12, success_calls: 12, failure_calls: 0, total_tokens: 2_100_000, cost: 0.45, cache_hit_rate: null },
  { model: 'gemini-3.1-flash-lite-preview', requests: 5, success_calls: 5, failure_calls: 0, total_tokens: 800_000, cost: 0.12, cache_hit_rate: 0 },
  { model: 'claude-haiku-4-5-20251001', requests: 2, success_calls: 2, failure_calls: 0, total_tokens: 210_000, cost: 0.04 },
];

const SAMPLE_USAGE_7D: AntigravityModelUsage[] = [
  { model: 'claude-opus-4-6-thinking', requests: 1800, success_calls: 1790, failure_calls: 10, total_tokens: 460_000_000, cost: 150, cache_hit_rate: 94.6, cache_saved_cost: 482.5 },
  { model: 'gemini-3.1-pro-preview', requests: 720, success_calls: 716, failure_calls: 4, total_tokens: 168_000_000, cost: 47.2, cache_hit_rate: 85.1, cache_saved_cost: 112.4 },
  { model: 'claude-sonnet-4-5', requests: 260, success_calls: 258, failure_calls: 2, total_tokens: 58_000_000, cost: 16.8, cache_hit_rate: 80.2, cache_saved_cost: 38.6 },
  { model: 'gemini-2.5-pro', requests: 100, success_calls: 100, failure_calls: 0, total_tokens: 24_800_000, cost: 7.6, cache_hit_rate: 67.4, cache_saved_cost: 9.2 },
  { model: 'gemini-3-flash-preview', requests: 48, success_calls: 48, failure_calls: 0, total_tokens: 8_400_000, cost: 1.8, cache_hit_rate: 51.0, cache_saved_cost: 2.1 },
  { model: 'gemini-3.1-flash-lite-preview', requests: 16, success_calls: 16, failure_calls: 0, total_tokens: 2_800_000, cost: 0.42, cache_hit_rate: 39.0, cache_saved_cost: 0.3 },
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
  modelUsage5h?: AntigravityModelUsage[];
  modelUsage24h?: AntigravityModelUsage[];
  modelUsage7d?: AntigravityModelUsage[];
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
        ...(opts.modelUsage5h !== undefined ? { model_usage_5h: structuredClone(opts.modelUsage5h) } : {}),
        ...(opts.modelUsage24h !== undefined ? { model_usage_24h: structuredClone(opts.modelUsage24h) } : {}),
        ...(opts.modelUsage7d !== undefined ? { model_usage_7d: structuredClone(opts.modelUsage7d) } : {}),
        ...(opts.modelUsage !== undefined ? { model_usage: structuredClone(opts.modelUsage) } : {}),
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

describe('server DTO projection for 4-window AGY model_usage, tail aggregation & rev determinism', () => {
  it('projects lean PanelModelUsage for 5h/24h/7d/all on summary only and strips call status & non-positive saved cost', () => {
    const snap = makeSnapshot({
      modelUsage5h: SAMPLE_USAGE_5H,
      modelUsage24h: SAMPLE_USAGE_24H,
      modelUsage7d: SAMPLE_USAGE_7D,
      modelUsage: SAMPLE_USAGE_ALL,
    });
    const projected = projectPanelSnapshot(snap, { showAis: false });
    const summary = projected.antigravity.summary;

    expect(summary.model_usage_5h).toHaveLength(3);
    expect(summary.model_usage_24h).toHaveLength(7);
    expect(summary.model_usage_7d).toHaveLength(6);
    expect(summary.model_usage).toHaveLength(8);
    for (const key of ['model_usage', 'model_usage_5h', 'model_usage_24h', 'model_usage_7d']) {
      expect(key in projected.antigravity.accounts[0]!).toBe(false);
    }

    const first5h = summary.model_usage_5h![0]!;
    expect(first5h).toEqual({
      model: 'claude-opus-4-6-thinking',
      requests: 88,
      total_tokens: 24_000_000,
      cost: 7.8,
      cache_hit_rate: 96.2,
      cache_saved_cost: 26.4,
    });
    expect('success_calls' in first5h).toBe(false);
    expect('failure_calls' in first5h).toBe(false);

    const first24h = summary.model_usage_24h![0]!;
    expect(first24h).toEqual({
      model: 'claude-opus-4-6-thinking',
      requests: 450,
      total_tokens: 115_000_000,
      cost: 37.5,
      cache_hit_rate: 95.1,
      cache_saved_cost: 120.4,
    });

    // cache_saved_cost <= 0 is omitted
    const fourth = summary.model_usage_24h![3]!;
    expect(fourth.cache_hit_rate).toBe(62.5);
    expect('cache_saved_cost' in fourth).toBe(false);

    // cache_hit_rate: null is omitted; finite 0 is preserved
    expect('cache_hit_rate' in summary.model_usage_24h![4]!).toBe(false);
    expect(summary.model_usage_24h![5]!.cache_hit_rate).toBe(0);
  });

  it('keeps <=12 models verbatim and aggregates long tail (>12 models) into a single summary entry preserving exact totals', () => {
    const exact12: AntigravityModelUsage[] = Array.from({ length: PANEL_MODEL_USAGE_MAX_ITEMS }, (_, i) => ({
      model: `model-${i + 1}`,
      requests: 100 - i * 5,
      total_tokens: (100 - i * 5) * 10_000,
      cost: 1 + i * 0.1,
    }));
    const proj12 = projectPanelSnapshot(makeSnapshot({ modelUsage7d: exact12 }), { showAis: false });
    expect(proj12.antigravity.summary.model_usage_7d).toHaveLength(PANEL_MODEL_USAGE_MAX_ITEMS);
    expect(proj12.antigravity.summary.model_usage_7d![PANEL_MODEL_USAGE_MAX_ITEMS - 1]!.model).toBe('model-12');

    const long16: AntigravityModelUsage[] = Array.from({ length: 16 }, (_, i) => ({
      model: `model-${i + 1}`,
      requests: 200 - i * 10,
      total_tokens: (200 - i * 10) * 100_000,
      cost: Math.round((20 - i) * 100) / 100,
      cache_hit_rate: 80,
      cache_saved_cost: i >= 14 ? 0 : 1.5,
    }));
    const proj16 = projectPanelSnapshot(makeSnapshot({ modelUsage: long16 }), { showAis: false });
    const list = proj16.antigravity.summary.model_usage!;
    expect(list).toHaveLength(PANEL_MODEL_USAGE_MAX_ITEMS);
    const tailBucket = list[PANEL_MODEL_USAGE_MAX_ITEMS - 1]!;
    expect(tailBucket.model).toBe('其余 5 款');
    expect('cache_hit_rate' in tailBucket).toBe(false);
    expect(tailBucket.requests).toBe(90 + 80 + 70 + 60 + 50);
    expect(tailBucket.total_tokens).toBe((90 + 80 + 70 + 60 + 50) * 100_000);
    expect(tailBucket.cost).toBe(9 + 8 + 7 + 6 + 5);
    expect(tailBucket.cache_saved_cost).toBe(4.5);
    expect(countModelUsageModels(list)).toBe(16);
  });

  it('omits all 4 model_usage fields on legacy/empty boards and keeps rev deterministic across stripped vs live fields', () => {
    const pubCfg = toPublicConfig({ url: 'http://127.0.0.1:18380', passcode: '', showAis: false, compactQuota: true });

    const legacyProjected = projectPanelSnapshot(makeSnapshot(), pubCfg);
    for (const key of ['model_usage', 'model_usage_5h', 'model_usage_24h', 'model_usage_7d']) {
      expect(key in legacyProjected.antigravity.summary).toBe(false);
    }

    const emptyProjected = projectPanelSnapshot(
      makeSnapshot({ modelUsage: [], modelUsage5h: [], modelUsage24h: [], modelUsage7d: [] }),
      pubCfg,
    );
    for (const key of ['model_usage', 'model_usage_5h', 'model_usage_24h', 'model_usage_7d']) {
      expect(key in emptyProjected.antigravity.summary).toBe(false);
    }
    expect(computeSnapshotRev(legacyProjected, pubCfg)).toBe(computeSnapshotRev(emptyProjected, pubCfg));

    // Stripped success_calls/failure_calls ticks do NOT invalidate rev; 5h / 7d request ticks DO invalidate rev
    const snapA = makeSnapshot({
      modelUsage5h: SAMPLE_USAGE_5H,
      modelUsage24h: SAMPLE_USAGE_24H,
      modelUsage7d: SAMPLE_USAGE_7D,
      modelUsage: SAMPLE_USAGE_ALL,
    });
    const revA = computeSnapshotRev(projectPanelSnapshot(snapA, pubCfg), pubCfg);

    const snapStrippedTick = structuredClone(snapA);
    snapStrippedTick.antigravity.summary.model_usage_5h![0]!.success_calls = 86;
    snapStrippedTick.antigravity.summary.model_usage_5h![0]!.failure_calls = 2;
    snapStrippedTick.antigravity.summary.model_usage_7d![0]!.success_calls = 1785;
    expect(computeSnapshotRev(projectPanelSnapshot(snapStrippedTick, pubCfg), pubCfg)).toBe(revA);

    const snap5hTick = structuredClone(snapA);
    snap5hTick.antigravity.summary.model_usage_5h![0]!.requests = 92;
    expect(computeSnapshotRev(projectPanelSnapshot(snap5hTick, pubCfg), pubCfg)).not.toBe(revA);

    const snap7dTick = structuredClone(snapA);
    snap7dTick.antigravity.summary.model_usage_7d![0]!.requests = 1805;
    expect(computeSnapshotRev(projectPanelSnapshot(snap7dTick, pubCfg), pubCfg)).not.toBe(revA);
  });
});

describe('panel AGY 4-window model usage drawer, empty-cycle handling, 15s polling preservation & <286px width guard', () => {
  it('hides cleanly when all 4 model usage lists are absent or empty (legacy board compatibility)', () => {
    const { doc } = createMiniDom();
    const state = createAgModelUsageUiState();
    expect(renderAgModelUsageDrawer({ active_accounts: 1 }, state, { doc: doc as unknown as Document })).toBeNull();
    expect(
      renderAgModelUsageDrawer(
        { active_accounts: 1, model_usage_5h: [], model_usage_24h: [], model_usage_7d: [], model_usage: [] },
        state,
        { doc: doc as unknown as Document },
      ),
    ).toBeNull();
  });

  it('formats dynamic collapsed toggle labels across all non-empty window combinations', () => {
    const empty: ModelUsageWindows = { '5h': [], '24h': [], '7d': [], all: [] };
    const p5h = extractModelUsageWindows(
      projectPanelSnapshot(makeSnapshot({ modelUsage5h: SAMPLE_USAGE_5H }), { showAis: false }).antigravity.summary,
    )['5h'];
    const p24h = extractModelUsageWindows(
      projectPanelSnapshot(makeSnapshot({ modelUsage24h: SAMPLE_USAGE_24H }), { showAis: false }).antigravity.summary,
    )['24h'];
    const p7d = extractModelUsageWindows(
      projectPanelSnapshot(makeSnapshot({ modelUsage7d: SAMPLE_USAGE_7D }), { showAis: false }).antigravity.summary,
    )['7d'];
    const pAll = extractModelUsageWindows(
      projectPanelSnapshot(makeSnapshot({ modelUsage: SAMPLE_USAGE_ALL }), { showAis: false }).antigravity.summary,
    ).all;

    // 5h + 7d present -> 5h / 7d
    expect(formatModelUsageToggleLabel({ '5h': p5h, '24h': p24h, '7d': p7d, all: pAll }))
      .toBe('模型调用分布 · 5h 134 / 7d 2.9K');
    // 5h empty -> 24h / 7d
    expect(formatModelUsageToggleLabel({ '5h': [], '24h': p24h, '7d': p7d, all: pAll }))
      .toBe('模型调用分布 · 24h 739 / 7d 2.9K');
    // 5h & 24h empty -> 7d / 累计
    expect(formatModelUsageToggleLabel({ '5h': [], '24h': [], '7d': p7d, all: pAll }))
      .toBe('模型调用分布 · 7d 2.9K / 累计 7.4K');
    // Legacy v1.4.0 board (only 24h & all) -> 24h / 累计
    expect(formatModelUsageToggleLabel({ '5h': [], '24h': p24h, '7d': [], all: pAll }))
      .toBe('模型调用分布 · 24h 739 / 累计 7.4K');
    // Single-window fallbacks
    expect(formatModelUsageToggleLabel({ ...empty, '5h': p5h })).toBe('模型调用分布 · 5h 134');
    expect(formatModelUsageToggleLabel({ ...empty, '7d': p7d })).toBe('模型调用分布 · 7d 2.9K');
    expect(formatModelUsageToggleLabel({ ...empty, all: pAll })).toBe('模型调用分布 · 累计 7.4K');
    expect(formatModelUsageToggleLabel({ ...empty, '5h': p5h, '24h': p24h })).toBe('模型调用分布 · 5h 134 / 24h 739');
  });

  it('defaults to 5h, supports all 4 clickable tabs (5h|24h|7d|累计), tail expansion & preserves state + pop-tip across 15s polling', () => {
    const clockMs = 5_000;
    const { body, root, doc, win } = createMiniDom({ width: 360, height: 640 });
    const popTip = createPopTipController({
      doc: doc as unknown as Document,
      win: win as unknown as Window,
      now: () => clockMs,
      raf: (cb) => cb(),
    });

    const state = createAgModelUsageUiState();
    const snap1 = projectPanelSnapshot(makeSnapshot({
      modelUsage5h: SAMPLE_USAGE_5H,
      modelUsage24h: SAMPLE_USAGE_24H,
      modelUsage7d: SAMPLE_USAGE_7D,
      modelUsage: SAMPLE_USAGE_ALL,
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
    expect(toggleBtn.querySelector('.pq-full-toggle-text')?.textContent).toBe('模型调用分布 · 5h 134 / 7d 2.9K');

    // Expand -> defaults to first non-empty ('5h'), renders all 4 segmented buttons enabled
    toggleBtn.click();
    expect(state.expanded).toBe(true);
    expect(drawerBody.hidden).toBe(false);
    const segButtons = drawerBody.querySelectorAll('.pq-mu-seg-btn');
    expect(segButtons.map((b) => b.textContent)).toEqual(['5h', '24h', '7d', '累计']);
    expect(segButtons.every((b) => !b.disabled)).toBe(true);
    expect(drawerBody.querySelector('[data-pq-mu-win="5h"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(drawerBody.querySelector('.pq-mu-meta')?.textContent).toBe('本轮 5h · 3 款 · 134次');
    expect(drawerBody.querySelectorAll('.pq-mu-row')).toHaveLength(3);
    expect(drawerBody.querySelector('.pq-mu-more-btn')).toBeNull();

    // Switch to 7d -> Top 5 of 6 models + expand remaining 1
    drawerBody.querySelector('[data-pq-mu-win="7d"]')?.click();
    expect(state.selectedWindow).toBe('7d');
    expect(drawerBody.querySelector('[data-pq-mu-win="7d"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(drawerBody.querySelector('.pq-mu-meta')?.textContent).toBe('本轮 7d · 6 款 · 2.9K次');
    expect(drawerBody.querySelectorAll('.pq-mu-row')).toHaveLength(MODEL_USAGE_TOP_N);
    expect(drawerBody.querySelector('.pq-mu-more-btn')?.textContent).toBe('展开其余 1 款 ▾');

    // Expand 7d tail -> shows all 6 models & tap row #1 to pin pop-tip
    drawerBody.querySelector('.pq-mu-more-btn')?.click();
    expect(state.tailExpanded['7d']).toBe(true);
    const rows7d = drawerBody.querySelectorAll('.pq-mu-row');
    expect(rows7d).toHaveLength(6);
    const top7dRow = rows7d[0]!;
    expect(top7dRow.dataset.pqTipId).toBe('ag-mu-7d-claude-opus-4-6-thinking');
    doc.dispatch('click', { target: top7dRow, stopPropagation: () => {} });
    expect(popTip.isOpen()).toBe(true);
    expect(popTip.getActiveTipId()).toBe('ag-mu-7d-claude-opus-4-6-thinking');
    const tipEl = body.querySelector('.pq-pop-tip')!;
    expect(tipEl.querySelector('.pq-pop-tip-title')?.textContent).toBe('claude-opus-4-6-thinking（本轮 7d）');
    expect(tipEl.querySelector('.pq-pop-tip-body')?.textContent).toContain('调用 1,800 次');

    // Simulate 15s polling re-render with incremented 7d requests -> preserves 7d tab, tail expansion, and open pop-tip!
    const snap2Raw = makeSnapshot({
      modelUsage5h: SAMPLE_USAGE_5H,
      modelUsage24h: SAMPLE_USAGE_24H,
      modelUsage7d: SAMPLE_USAGE_7D,
      modelUsage: SAMPLE_USAGE_ALL,
    });
    snap2Raw.antigravity.summary.model_usage_7d![0]!.requests = 1860;
    const snap2 = projectPanelSnapshot(snap2Raw, { showAis: false });

    popTip.markRenderSyncing();
    root.replaceChildren();
    const drawer2 = renderAgModelUsageDrawer(snap2.antigravity.summary, state, {
      doc: doc as unknown as Document,
      onHideTip: () => popTip.hide(),
    }) as unknown as MiniElement;
    root.appendChild(drawer2);
    popTip.syncAfterRender(root as unknown as ParentNode);

    expect(drawer2.querySelector('.pq-mu-body')?.hidden).toBe(false);
    expect(drawer2.querySelector('[data-pq-mu-win="7d"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(drawer2.querySelectorAll('.pq-mu-row')).toHaveLength(6);
    expect(popTip.isOpen()).toBe(true);
    expect(popTip.getActiveTipId()).toBe('ag-mu-7d-claude-opus-4-6-thinking');
    expect(tipEl.querySelector('.pq-pop-tip-body')?.textContent).toContain('调用 1,860 次');

    // Switch to cumulative ('all') -> hides 7d tip, renders Top 5 of 8 + expand remaining 3
    drawer2.querySelector('[data-pq-mu-win="all"]')?.click();
    expect(popTip.isOpen()).toBe(false);
    expect(state.selectedWindow).toBe('all');
    expect(drawer2.querySelectorAll('.pq-mu-row')).toHaveLength(MODEL_USAGE_TOP_N);
    expect(drawer2.querySelector('.pq-mu-more-btn')?.textContent).toBe('展开其余 3 款 ▾');

    drawer2.querySelector('.pq-mu-more-btn')?.click();
    expect(state.tailExpanded.all).toBe(true);
    const allRows = drawer2.querySelectorAll('.pq-mu-row');
    expect(allRows).toHaveLength(8);
    expect(allRows[0]!.querySelector('.pq-mu-val')?.textContent).toBe('4.5K次 · 61%');
    expect(allRows[0]!.querySelector('.pq-mu-sub')?.textContent).toBe('1.15B · $375 · 缓95%');

    popTip.dispose();
  });

  it('keeps all 4 tabs clickable when 5h/7d are omitted or empty and displays friendly empty-cycle state without error', () => {
    const { root, doc } = createMiniDom({ width: 360, height: 640 });

    // Scenario A: New board right after 5h reset (model_usage_5h omitted/empty, 24h & 7d & all populated)
    const state = createAgModelUsageUiState();
    state.expanded = true;
    const snapAfterReset = projectPanelSnapshot(makeSnapshot({
      modelUsage5h: [],
      modelUsage24h: SAMPLE_USAGE_24H,
      modelUsage7d: SAMPLE_USAGE_7D,
      modelUsage: SAMPLE_USAGE_ALL,
    }), { showAis: false });

    const drawer = renderAgModelUsageDrawer(snapAfterReset.antigravity.summary, state, {
      doc: doc as unknown as Document,
    }) as unknown as MiniElement;
    root.appendChild(drawer);

    // Auto-selects first non-empty ('24h') while all 4 buttons remain clickable
    expect(drawer.querySelector('.pq-full-toggle-text')?.textContent).toBe('模型调用分布 · 24h 739 / 7d 2.9K');
    expect(drawer.querySelector('[data-pq-mu-win="24h"]')?.getAttribute('aria-pressed')).toBe('true');
    const btn5h = drawer.querySelector('[data-pq-mu-win="5h"]')!;
    expect(btn5h.disabled).toBe(false);
    expect(btn5h.classList.contains('is-empty')).toBe(true);

    // Click '5h' -> switches cleanly to '5h' and displays friendly empty message
    btn5h.click();
    expect(state.selectedWindow).toBe('5h');
    expect(drawer.querySelector('[data-pq-mu-win="5h"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(drawer.querySelector('.pq-mu-meta')?.textContent).toBe('本轮 5h · 0次');
    expect(drawer.querySelector('.pq-mu-empty')?.textContent).toBe('本轮 5h 周期暂无调用');
    expect(drawer.querySelectorAll('.pq-mu-row')).toHaveLength(0);
    expect(drawer.querySelector('.pq-mu-more-btn')).toBeNull();

    // Next 15s poll still empty -> keeps '5h' selected without snapping away
    const drawerStillEmpty = renderAgModelUsageDrawer(snapAfterReset.antigravity.summary, state, {
      doc: doc as unknown as Document,
    }) as unknown as MiniElement;
    expect(drawerStillEmpty.querySelector('[data-pq-mu-win="5h"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(drawerStillEmpty.querySelector('.pq-mu-empty')?.textContent).toBe('本轮 5h 周期暂无调用');

    // Subsequent poll gets 5h traffic -> immediately shows rows on '5h'
    const snapWith5h = projectPanelSnapshot(makeSnapshot({
      modelUsage5h: SAMPLE_USAGE_5H,
      modelUsage24h: SAMPLE_USAGE_24H,
      modelUsage7d: SAMPLE_USAGE_7D,
      modelUsage: SAMPLE_USAGE_ALL,
    }), { showAis: false });
    const drawerWith5h = renderAgModelUsageDrawer(snapWith5h.antigravity.summary, state, {
      doc: doc as unknown as Document,
    }) as unknown as MiniElement;
    expect(drawerWith5h.querySelector('[data-pq-mu-win="5h"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(drawerWith5h.querySelector('.pq-mu-empty')).toBeNull();
    expect(drawerWith5h.querySelectorAll('.pq-mu-row')).toHaveLength(3);

    // Scenario B: Legacy v1.4.0 board (only model_usage_24h & model_usage, neither 5h nor 7d present)
    const legacyState = createAgModelUsageUiState();
    legacyState.expanded = true;
    const snapLegacyV140 = projectPanelSnapshot(makeSnapshot({
      modelUsage24h: SAMPLE_USAGE_24H,
      modelUsage: SAMPLE_USAGE_ALL,
    }), { showAis: false });
    const legacyDrawer = renderAgModelUsageDrawer(snapLegacyV140.antigravity.summary, legacyState, {
      doc: doc as unknown as Document,
    }) as unknown as MiniElement;
    expect(legacyDrawer.querySelector('.pq-full-toggle-text')?.textContent).toBe('模型调用分布 · 24h 739 / 累计 7.4K');
    expect(legacyDrawer.querySelector('[data-pq-mu-win="24h"]')?.getAttribute('aria-pressed')).toBe('true');
    legacyDrawer.querySelector('[data-pq-mu-win="7d"]')?.click();
    expect(legacyDrawer.querySelector('.pq-mu-empty')?.textContent).toBe('本轮 7d 周期暂无调用');

    // Scenario C: Only cumulative ('all') populated -> default selects 'all'
    const allOnlyWindows = extractModelUsageWindows(
      projectPanelSnapshot(makeSnapshot({ modelUsage: SAMPLE_USAGE_ALL }), { showAis: false }).antigravity.summary,
    );
    expect(resolveModelUsageWindow(null, allOnlyWindows)).toBe('all');
    expect(formatModelUsageEmptyText('all')).toBe('暂无累计调用记录');
    expect(formatModelUsageWindowLabel('5h')).toBe('本轮 5h');
    expect(formatModelUsageWindowLabel('7d')).toBe('本轮 7d');
  });

  it('guards 360dp <286px (card inner ~244px) width budget for toggle label, 4-tab switcher, rows, CSS & bundled panel/main.js', () => {
    // 1. 4-tab segmented switcher width budget at 0.72em (~10px; even unscaled 14px text + padding fits well inside 244px)
    const segLabels = ['5h', '24h', '7d', '累计'];
    const segTextPxAt072em = segLabels.reduce((acc, lbl) => acc + estimateMobileTextWidthPx(lbl) * 0.72 + 11, 4);
    expect(segTextPxAt072em).toBeLessThan(130);
    // Remaining room for meta text on the same line inside 244px card inner width
    const metaWorstPxAt074em = estimateMobileTextWidthPx('本轮 7d · 14 款 · 9.9K次') * 0.74;
    expect(segTextPxAt072em + 6 + metaWorstPxAt074em).toBeLessThan(MODEL_USAGE_PANEL_INNER_MAX_PX);

    // 2. Collapsed toggle button text budget inside 244px card inner width (at 0.81em font, minus dot/chevron/padding ~44px)
    const worstToggleLabel = '模型调用分布 · 5h 99.9K / 7d 999K';
    const toggleInnerPx = estimateMobileTextWidthPx(worstToggleLabel) * 0.81 + 44;
    expect(toggleInnerPx).toBeLessThan(MODEL_USAGE_PANEL_INNER_MAX_PX);

    // 3. Row right text & sub text width safety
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
        item: { model: '其余 9 款', requests: 42, total_tokens: 4_200_000, cost: 1.35 },
        total: 1000,
      },
    ];

    for (const { item, total } of worstCases) {
      const rightText = formatModelUsageRightText(item, total);
      const subText = formatModelUsageSubText(item);
      expect(estimateMobileTextWidthPx(rightText)).toBeLessThan(120);
      expect(estimateMobileTextWidthPx(subText)).toBeLessThan(MODEL_USAGE_PANEL_INNER_MAX_PX);
      expect(estimateMobileTextWidthPx(subText)).toBeLessThan(MOBILE_COMPACT_ROW_MAX_PX);

      for (const winId of MODEL_USAGE_WINDOW_ORDER) {
        const tip = buildModelUsagePopTip(item, total, winId);
        expect(tip.id).toBe(`ag-mu-${winId}-${item.model}`);
        expect(tip.title).toContain(item.model);
        expect(tip.title).toContain(formatModelUsageWindowLabel(winId));
        expect(tip.text).toContain('调用');
      }
    }

    expect(formatCompactCount(4500)).toBe('4.5K');
    expect(formatCompactCount(1000)).toBe('1K');
    expect(formatCompactUsd(375)).toBe('$375');
    expect(formatCompactUsd(12_500)).toBe('$12.5k');

    // 4. CSS minification & overflow rules
    const minified = minifyCss(PANEL_CSS);
    expect(minified).toContain('.pq-mu-name{font-weight:600;font-size:0.82em;min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}');
    expect(minified).toContain('.pq-mu-val{flex-shrink:0;white-space:nowrap;');
    expect(minified).toContain('.pq-mu-seg-btn.is-empty:not(.is-active){opacity:0.62}');
    expect(minified).toContain('.pq-mu-empty{padding:10px 8px;');
    expect(minified).toContain('.pq-bar-track.is-thin{height:3.5px}');
    expect(minified).toContain('calc(var(--pq-radius) - 4px)');
    expect(minified).toContain('calc(var(--pq-radius) - 5px)');
    expect(minified).toContain('calc(100vw - 16px)');
    const calcMatches = minified.match(/calc\((?:[^()]+|\([^()]*\))+\)/g) ?? [];
    expect(calcMatches.length).toBeGreaterThan(0);
    for (const expr of calcMatches) {
      const withoutVars = expr.replace(/var\([^)]+\)/g, 'VAR');
      expect(withoutVars).not.toMatch(/[^\s][+-]|[+-][^\s]/);
    }

    // 5. Bundled panel/main.js contains 4-window model usage drawer & empty cycle messages
    const bundle = fs.readFileSync(new URL('../panel/main.js', import.meta.url), 'utf8');
    expect(bundle).toContain('pq-mu-row');
    expect(bundle).toContain('pq-mu-seg');
    expect(bundle).toContain('pq-mu-empty');
    expect(bundle).toContain('ag-mu-');
    expect(bundle).toContain('model_usage_5h');
    expect(bundle).toContain('model_usage_7d');
    expect(bundle).toContain('本轮 5h 周期暂无调用');
    expect(bundle).toContain('本轮 7d 周期暂无调用');
  });
});

describe('plugin/tui.tsx [m] 5-state model usage ranking, <=60 col guard & AIS used_requests', () => {
  it('cycles hidden -> 5h -> 24h -> 7d -> all -> hidden skipping empty lists, keeps rows <=60 cols and header <=65 cols', async () => {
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

    // All 4 populated: hidden -> 5h -> 24h -> 7d -> all -> hidden
    const agAll4 = {
      online: true,
      summary: {
        model_usage_5h: SAMPLE_USAGE_5H,
        model_usage_24h: SAMPLE_USAGE_24H,
        model_usage_7d: SAMPLE_USAGE_7D,
        model_usage: SAMPLE_USAGE_ALL,
      },
    };
    expect(tui.cycleModelRankView('hidden', agAll4)).toBe('5h');
    expect(tui.cycleModelRankView('5h', agAll4)).toBe('24h');
    expect(tui.cycleModelRankView('24h', agAll4)).toBe('7d');
    expect(tui.cycleModelRankView('7d', agAll4)).toBe('all');
    expect(tui.cycleModelRankView('all', agAll4)).toBe('hidden');

    // 5h empty (freshly reset): hidden -> 24h -> 7d -> all -> hidden
    const agNo5h = {
      online: true,
      summary: {
        model_usage_5h: [],
        model_usage_24h: SAMPLE_USAGE_24H,
        model_usage_7d: SAMPLE_USAGE_7D,
        model_usage: SAMPLE_USAGE_ALL,
      },
    };
    expect(tui.cycleModelRankView('hidden', agNo5h)).toBe('24h');
    expect(tui.cycleModelRankView('24h', agNo5h)).toBe('7d');
    expect(tui.cycleModelRankView('7d', agNo5h)).toBe('all');
    expect(tui.cycleModelRankView('all', agNo5h)).toBe('hidden');
    expect(tui.resolveModelRankView('5h', agNo5h)).toBe('24h');

    // Only 5h & 7d populated: hidden -> 5h -> 7d -> hidden
    const agCyclesOnly = {
      online: true,
      summary: {
        model_usage_5h: SAMPLE_USAGE_5H,
        model_usage_7d: SAMPLE_USAGE_7D,
      },
    };
    expect(tui.cycleModelRankView('hidden', agCyclesOnly)).toBe('5h');
    expect(tui.cycleModelRankView('5h', agCyclesOnly)).toBe('7d');
    expect(tui.cycleModelRankView('7d', agCyclesOnly)).toBe('hidden');

    // Legacy v1.4.0 board (24h & all only): hidden -> 24h -> all -> hidden
    const agLegacyV140 = {
      online: true,
      summary: {
        model_usage_24h: SAMPLE_USAGE_24H,
        model_usage: SAMPLE_USAGE_ALL,
      },
    };
    expect(tui.cycleModelRankView('hidden', agLegacyV140)).toBe('24h');
    expect(tui.cycleModelRankView('24h', agLegacyV140)).toBe('all');
    expect(tui.cycleModelRankView('all', agLegacyV140)).toBe('hidden');

    // Cumulative only: skips empty 5h/24h/7d
    const agAllOnly = { online: true, summary: { model_usage_24h: [], model_usage: SAMPLE_USAGE_ALL } };
    expect(tui.cycleModelRankView('hidden', agAllOnly)).toBe('all');
    expect(tui.cycleModelRankView('all', agAllOnly)).toBe('hidden');
    expect(tui.resolveModelRankView('24h', agAllOnly)).toBe('all');

    // Legacy / empty: stays hidden
    const agLegacy = { online: true, summary: { active_accounts: 1 } };
    expect(tui.cycleModelRankView('hidden', agLegacy)).toBe('hidden');
    expect(tui.resolveModelRankView('5h', agLegacy)).toBe('hidden');

    // Header formatting & <= 60 display cols across all 4 modes
    const header5h = tui.formatModelUsageHeader('5h', SAMPLE_USAGE_5H);
    const header24h = tui.formatModelUsageHeader('24h', SAMPLE_USAGE_24H);
    const header7d = tui.formatModelUsageHeader('7d', SAMPLE_USAGE_7D);
    const headerAll = tui.formatModelUsageHeader('all', SAMPLE_USAGE_ALL);
    expect(header5h).toContain('模型调用 · 本轮 5h (Top 3');
    expect(header24h).toContain('模型调用 · 近 24h (Top 5/7');
    expect(header7d).toContain('模型调用 · 本轮 7d (Top 5/6');
    expect(headerAll).toContain('模型调用 · 累计 (Top 5/8');
    for (const h of [header5h, header24h, header7d, headerAll]) {
      expect(displayCols(h)).toBeLessThanOrEqual(60);
    }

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
        model_usage_5h: SAMPLE_USAGE_5H,
        model_usage_24h: SAMPLE_USAGE_24H,
        model_usage_7d: SAMPLE_USAGE_7D,
        model_usage: SAMPLE_USAGE_ALL,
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

describe('plugin/index.js pool_quota 4-window model_usage, used_requests & legacy fallback', () => {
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

  it('keeps all 7 card bindings intact and includes model_usage_5h/24h/7d/all & aistudio used_requests by default', async () => {
    const snap = makeSnapshot({
      modelUsage5h: SAMPLE_USAGE_5H,
      modelUsage24h: SAMPLE_USAGE_24H,
      modelUsage7d: SAMPLE_USAGE_7D,
      modelUsage: SAMPLE_USAGE_ALL,
      aisUsedRequests: 145,
    });
    const out = await callPoolQuota(snap, { scope: 'all' });

    for (const key of ['pool_label', 'summary', 'status_badge', 'ag_5h', 'ag_weekly', 'ais_summary', 'next_reset']) {
      expect(typeof out[key]).toBe('string');
    }

    const ag = out.antigravity as {
      model_usage_5h?: Array<Record<string, unknown>>;
      model_usage_24h?: Array<Record<string, unknown>>;
      model_usage_7d?: Array<Record<string, unknown>>;
      model_usage?: Array<Record<string, unknown>>;
    };
    expect(ag.model_usage_5h).toHaveLength(3);
    expect(ag.model_usage_24h).toHaveLength(7);
    expect(ag.model_usage_7d).toHaveLength(6);
    expect(ag.model_usage).toHaveLength(8);
    expect(ag.model_usage_5h![0]).toEqual({
      model: 'claude-opus-4-6-thinking',
      requests: 88,
      total_tokens: 24_000_000,
      cost: 7.8,
      cache_hit_rate: 96.2,
      cache_saved_cost: 26.4,
    });
    expect(ag.model_usage_7d![0]).toEqual({
      model: 'claude-opus-4-6-thinking',
      requests: 1800,
      total_tokens: 460_000_000,
      cost: 150,
      cache_hit_rate: 94.6,
      cache_saved_cost: 482.5,
    });

    const ais = out.aistudio as {
      models?: Array<{ id: string; used_requests: number; remaining_requests: number }>;
    };
    expect(ais.models).toHaveLength(2);
    expect(ais.models![0]!.used_requests).toBe(145);
    expect(ais.models![0]!.remaining_requests).toBe(955);
    expect(ais.models![1]!.used_requests).toBe(0);
  });

  it('respects include_models: false, omits absent/empty windows, and degrades cleanly on legacy boards', async () => {
    const snap = makeSnapshot({
      modelUsage5h: SAMPLE_USAGE_5H,
      modelUsage24h: SAMPLE_USAGE_24H,
      modelUsage7d: SAMPLE_USAGE_7D,
      modelUsage: SAMPLE_USAGE_ALL,
    });
    const noModelsOut = await callPoolQuota(snap, { scope: 'all', include_models: false });
    const agNo = noModelsOut.antigravity as Record<string, unknown>;
    const aisNo = noModelsOut.aistudio as Record<string, unknown>;
    for (const key of ['model_usage_5h', 'model_usage_24h', 'model_usage_7d', 'model_usage']) {
      expect(key in agNo).toBe(false);
    }
    expect('models' in aisNo).toBe(false);

    // Partial presence: 5h empty/omitted, 7d present -> only non-empty present fields included
    const partialOut = await callPoolQuota(
      makeSnapshot({ modelUsage5h: [], modelUsage7d: SAMPLE_USAGE_7D }),
      { scope: 'antigravity', include_models: true },
    );
    const agPartial = partialOut.antigravity as Record<string, unknown>;
    expect('model_usage_5h' in agPartial).toBe(false);
    expect('model_usage_24h' in agPartial).toBe(false);
    expect('model_usage_7d' in agPartial).toBe(true);
    expect('model_usage' in agPartial).toBe(false);

    // Legacy board without any model_usage fields
    const legacyOut = await callPoolQuota(makeSnapshot(), { scope: 'all', include_models: true });
    const agLegacy = legacyOut.antigravity as Record<string, unknown>;
    for (const key of ['model_usage_5h', 'model_usage_24h', 'model_usage_7d', 'model_usage']) {
      expect(key in agLegacy).toBe(false);
    }
  });
});
