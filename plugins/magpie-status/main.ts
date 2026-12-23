import type { PluginContext, PluginActivation } from 'alma-plugin-api';

/**
 * Magpie Status
 *
 * Three separate status bar items (each with its own tooltip):
 *   ⚡ tps       - latest turn tokens/s (from /api/threads/:id/messages metadata)
 *   额度 ...     - magpie provider quotas (GET {baseUrl}/v1/magpie/quotas)
 *   权限 自动/询问 - tool approval mode (security.autoApproveToolRequests)
 *
 * Click the quota item: full breakdown + pick which providers / windows to show.
 * Providers and windows are multi-select quick picks, stored in plugin storage.
 */

interface QuotaWindow {
    name: string;
    used?: number;
    remaining?: number;
    display?: string;
    resetsAt?: string;
    aside?: boolean;
    unit?: string;
    limit?: number;
}

interface QuotaRow {
    provider: string;
    name?: string;
    kind?: string;
    plan?: string;
    user?: string;
    windows?: QuotaWindow[];
    error?: string;
    balance?: string;
    readAt?: string;
}

interface ProviderSummary {
    provider: string;
    remaining: number | null;
    windowName: string;
    windowDisplay?: string;
    balance?: string;
}

const SHORT_NAMES: Record<string, string> = {
    'workbuddy-ai': 'wb-ai',
    workbuddy: 'wb',
    'opencode-go': 'go',
    'opencode-zen-free': 'zen',
    openrouter: 'or',
    codearts: 'ca',
    copilot: 'cp',
    'qoder-cn': 'qoder',
};

const shortName = (p: string) => SHORT_NAMES[p] ?? p;

const fmtPct = (v: number) => {
    const r = Math.round(v * 10) / 10;
    return `${Number.isInteger(r) ? r : r.toFixed(1)}%`;
};

const fmtInt = (n: number) => Number(n).toLocaleString('en-US');

// 压缩数字：1,642,996 → 1.6M（dec=小数位，超出位数直接舍去，不四舍五入）
const fmtCompact = (n: number, dec = 1): string => {
    if (!isFinite(n)) return '—';
    const d = Math.max(0, Math.min(4, Math.round(dec)));
    const sign = n < 0 ? '-' : '';
    const v = Math.abs(n);
    const unit = v >= 1e9 ? 1e9 : v >= 1e6 ? 1e6 : v >= 1e3 ? 1e3 : 1;
    const suffix = unit === 1e9 ? 'B' : unit === 1e6 ? 'M' : unit === 1e3 ? 'K' : '';
    const p = Math.pow(10, d);
    const x = Math.floor((v / unit) * p) / p;
    const text = d === 0 ? String(x) : x.toFixed(d).replace(/\.?0+$/, '');
    return sign + text + suffix;
};
// 成本：$ 按小数位舍去
const fmtCost = (n: number, dec = 4): string => {
    if (!isFinite(n)) return '$—';
    const d = Math.max(0, Math.min(6, Math.round(dec)));
    const p = Math.pow(10, d);
    return '$' + (Math.floor(n * p + 1e-9) / p).toFixed(d);
};
// 短成本：去掉末尾 0
const fmtCostShort = (n: number, dec = 4): string => {
    if (!isFinite(n)) return '$—';
    const d = Math.max(0, Math.min(6, Math.round(dec)));
    const p = Math.pow(10, d);
    const t = (Math.floor(n * p + 1e-9) / p).toFixed(d);
    return '$' + (d > 0 ? t.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') : t);
};

// 自适应宽度的分隔线：先按内容最宽行算宽度（CJK/emoji 记 2 列），再把 SEP 占位替换成 ─
const SEP = '\u0000';
const dispWidth = (str: string): number => {
    let w = 0;
    for (const ch of str) {
        const cp = ch.codePointAt(0) ?? 0;
        const wide =
            (cp >= 0x1100 && cp <= 0x115f) ||
            (cp >= 0x2e80 && cp <= 0xa4cf) ||
            (cp >= 0xac00 && cp <= 0xd7a3) ||
            (cp >= 0xf900 && cp <= 0xfaff) ||
            (cp >= 0xfe30 && cp <= 0xfe4f) ||
            (cp >= 0xff00 && cp <= 0xff60) ||
            (cp >= 0xffe0 && cp <= 0xffe6) ||
            (cp >= 0x1f000 && cp <= 0x1faff);
        w += wide ? 2 : 1;
    }
    return w;
};
const fitLines = (lines: string[], maxW = 30): string => {
    let w = 0;
    for (const l of lines) if (l !== SEP) w = Math.max(w, dispWidth(l));
    w = Math.max(8, Math.min(maxW, w));
    // 这个字体里 ─ 实际渲染宽度约为普通字符 1.5 列（CJK=2 列），按 0.68 折算免得横线超出文字
    const sep = '─'.repeat(Math.max(4, Math.round(w * 0.68)));
    return lines.map((l) => (l === SEP ? sep : l)).join('\n');
};

export async function activate(context: PluginContext): Promise<PluginActivation> {
    const { ui, commands, events, settings, storage, logger } = context;
    logger.info('Magpie Status plugin activated');
    const PLUGIN_ID: string = (context as any).id ?? 'magpie-status';

    // 设置里的小数位
    const numDec = (): number => {
        const v = Number(settings.get<number>('magpieStatus.decimals', 1));
        return Number.isFinite(v) ? Math.max(0, Math.min(4, Math.round(v))) : 1;
    };
    const costDec = (): number => {
        const v = Number(settings.get<number>('magpieStatus.costDecimals', 4));
        return Number.isFinite(v) ? Math.max(0, Math.min(6, Math.round(v))) : 4;
    };
    const cFmt = (n: number) => fmtCompact(n, numDec());
    const costFmt = (n: number) => fmtCost(n, costDec());
    const costShort = (n: number) => fmtCostShort(n, costDec());

    // ── stored selections (empty = show everything) ────────
    let selectedProviders: string[] = [];
    let selectedWindows: string[] = [];
    try {
        selectedProviders = (await storage.local.get<string[]>('selectedProviders')) ?? [];
        selectedWindows = (await storage.local.get<string[]>('selectedWindows')) ?? [];
    } catch (e) {
        logger.warn(`load selection failed: ${e}`);
    }

    // 设置里的单选下拉（providerFilter / windowFilter）优先；未选时用 QuickPick 多选存的结果
    const ALL_FILTER = '(全部)';
    const activeProviders = (): string[] => {
        const f = settings.get<string>('magpieStatus.providerFilter', ALL_FILTER);
        return f && f !== ALL_FILTER ? [f] : selectedProviders;
    };
    const activeWindows = (): string[] => {
        const f = settings.get<string>('magpieStatus.windowFilter', ALL_FILTER);
        return f && f !== ALL_FILTER ? [f] : selectedWindows;
    };

    // ── state ──────────────────────────────────────────────
    let quotas: QuotaRow[] = [];
    let summaries: ProviderSummary[] = [];
    let quotaError: string | null = null;
    type TpsInfo = { tps: number; detail: string | null; live?: boolean };
    const tpsByThread = new Map<string, TpsInfo>();
    type UsageTotals = {
        inputTokens: number;
        outputTokens: number;
        cachedInputTokens: number;
        totalTokens: number;
        messageCount: number;
        pricing: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | null;
        contextPercent: number | null;
        contextTokens: number | null;
        contextWindow: number | null;
    };
    const usageByThread = new Map<string, UsageTotals>();
    const pricingByModel = new Map<string, any | null>();
    let activeThreadId: string | null = null;
    let liveTid: string | null = null;
    let autoApprove: boolean | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    const currentTps = (): TpsInfo | null => {
        const a = activeThreadId ? tpsByThread.get(activeThreadId) ?? null : null;
        if (a?.live) return a;
        const l = liveTid ? tpsByThread.get(liveTid) ?? null : null;
        if (l?.live) return l;
        return a ?? l;
    };

    const activeUsage = (): UsageTotals | null =>
        activeThreadId ? usageByThread.get(activeThreadId) ?? null : null;

    type Layout = 'v1' | 'v2' | 'v3' | 'v4';
    const LAYOUTS: { id: Layout; label: string }[] = [
        { id: 'v1', label: 'v1 分区卡片' },
        { id: 'v2', label: 'v2 进度条' },
        { id: 'v3', label: 'v3 极简' },
        { id: 'v4', label: 'v4 混合' },
    ];
    const layoutNow = (): Layout => {
        const raw = settings.get<string>('magpieStatus.layout', LAYOUTS[0].label);
        if (raw.startsWith('v2')) return 'v2';
        if (raw.startsWith('v3')) return 'v3';
        if (raw.startsWith('v4')) return 'v4';
        return 'v1';
    };
    const padR = (s: string, n: number) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
    const bar = (pct: number, width = 10): string => {
        const p = Math.max(0, Math.min(100, pct));
        const filled = Math.round((p / 100) * width);
        return '█'.repeat(filled) + '░'.repeat(width - filled);
    };
    const dot = (pct: number): string => (pct < 5 ? '🔴' : pct < 30 ? '🟠' : pct < 60 ? '🟡' : '🟢');
    const lineSep = (n = 30) => '─'.repeat(n);
    const FALLBACK_PER_M = 3.0;

    const usageCosts = (u: UsageTotals) => {
        const pr = u.pricing;
        if (!pr) {
            // 与官方 token-counter 相同的兜底：$3/1M，input/output 各一半
            const totalCost = ((u.inputTokens + u.outputTokens) / 1e6) * FALLBACK_PER_M;
            return { inputCost: totalCost / 2, outputCost: totalCost / 2, cacheReadCost: 0, totalCost, estimated: true };
        }
        const inputCost = (u.inputTokens / 1e6) * (pr.input ?? 0);
        const outputCost = (u.outputTokens / 1e6) * (pr.output ?? 0);
        const cacheReadCost = (u.cachedInputTokens / 1e6) * (pr.cacheRead ?? 0);
        return { inputCost, outputCost, cacheReadCost, totalCost: inputCost + outputCost + cacheReadCost, estimated: false };
    };

    const fmtDur = (ms: number): string => {
        if (!isFinite(ms) || ms < 0) return '—';
        if (ms >= 60000) return `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s`;
        return `${(ms / 1000).toFixed(1)}s`;
    };

    const describeUsage = (u: any): string => {
        const lines: string[] = [];
        const l1: string[] = [];
        if (typeof u.outputTokens === 'number') l1.push(`输出 ${fmtInt(u.outputTokens)} tok`);
        if (typeof u.streamingDurationMs === 'number') l1.push(`流式 ${fmtDur(u.streamingDurationMs)}`);
        if (l1.length) lines.push(l1.join(' · '));
        const l2: string[] = [];
        if (typeof u.peakTokensPerSecond === 'number') l2.push(`峰值 ${u.peakTokensPerSecond.toFixed(0)} tok/s`);
        if (typeof u.timeToFirstTokenMs === 'number') l2.push(`首 token ${fmtDur(u.timeToFirstTokenMs)}`);
        if (l2.length) lines.push(l2.join(' · '));
        return lines.join('\n');
    };

    const alignNow = () => (settings.get<string>('magpieStatus.alignment', 'right') === 'left' ? 'left' : 'right');

    // ── three status bar items ─────────────────────────────
    const buildItems = () => {
        const alignment = alignNow() as any;
        const tps = ui.createStatusBarItem({ id: 'magpie-status-tps', alignment, priority: 96 });
        const quota = ui.createStatusBarItem({ id: 'magpie-status-quota', alignment, priority: 92 });
        quota.command = `${PLUGIN_ID}.magpieStatus.showQuotas`;
        const perm = ui.createStatusBarItem({ id: 'magpie-status-permission', alignment, priority: 88 });
        perm.command = `${PLUGIN_ID}.magpieStatus.togglePermission`;
        const ctx = ui.createStatusBarItem({ id: 'magpie-status-usage', alignment, priority: 94 });
        ctx.command = `${PLUGIN_ID}.magpieStatus.showUsage`;
        return { tps, quota, perm, ctx, alignment: alignNow() };
    };
    let items = buildItems();

    // ── helpers ────────────────────────────────────────────
    const baseUrl = () =>
        settings.get<string>('magpieStatus.baseUrl', 'http://127.0.0.1:3425').replace(/\/+$/, '');

    const almaPort = () => (globalThis as any)?.process?.env?.ALMA_PORT ?? '23001';

    const fetchJson = async (url: string, ms = 8000): Promise<any> => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), ms);
        try {
            const res = await fetch(url, { signal: ctrl.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return await res.json();
        } finally {
            clearTimeout(t);
        }
    };

    // ── quota summary ──────────────────────────────────────
    const summarize = (rows: QuotaRow[]): ProviderSummary[] => {
        const onlyProviders = activeProviders();
        const onlyWindows = activeWindows();
        const map = new Map<string, ProviderSummary>();
        for (const row of rows) {
            if (onlyProviders.length && !onlyProviders.includes(row.provider)) continue;
            const ws = (row.windows ?? [])
                .filter((w) => typeof w.remaining === 'number')
                .filter((w) => !onlyWindows.length || onlyWindows.includes(w.name));
            if (!ws.length) {
                // 只有余额的 provider（kind: balance，无 windows）：bilibili / fuckrobot / openai 等
                if (row.balance && !map.has(row.provider)) {
                    map.set(row.provider, {
                        provider: row.provider,
                        remaining: null,
                        windowName: '余额',
                        windowDisplay: row.balance,
                        balance: row.balance,
                    });
                }
                continue;
            }
            let worst = ws[0];
            for (const w of ws) {
                if ((w.remaining as number) < (worst.remaining as number)) worst = w;
            }
            const cur = map.get(row.provider);
            if (!cur) {
                map.set(row.provider, {
                    provider: row.provider,
                    remaining: worst.remaining as number,
                    windowName: worst.name,
                    windowDisplay: worst.display,
                    ...(row.balance ? { balance: row.balance } : {}),
                });
            } else if (cur.remaining === null || (worst.remaining as number) < cur.remaining) {
                cur.remaining = worst.remaining as number;
                cur.windowName = worst.name;
                cur.windowDisplay = worst.display;
                if (row.balance) cur.balance = row.balance;
            } else if (row.balance && !cur.balance) {
                cur.balance = row.balance;
            }
        }
        return [...map.values()].sort((a, b) => {
            if (a.remaining === null && b.remaining === null) return a.provider.localeCompare(b.provider);
            if (a.remaining === null) return 1;
            if (b.remaining === null) return -1;
            return a.remaining - b.remaining;
        });
    };

    // ── tooltips（三套布局风格）────────────────────────────
    const tpsTooltip = (): string => {
        const L = layoutNow();
        const cur = currentTps();
        if (!cur) return '⚡ TPS: 还没有数据（发一条消息或正在生成时更新）';
        const head = cur.live ? '⚡ 实时 TPS（估算）' : '⚡ 上一轮 TPS';
        const dlines = (cur.detail ?? '').split('\n').filter(Boolean);
        if (L === 'v1' || L === 'v4') return fitLines([head, SEP, `${cur.tps.toFixed(1)} tok/s`, ...dlines]);
        if (L === 'v2') return [head, `${cur.tps.toFixed(1)} tok/s`, ...dlines.map((l) => `  ${l}`)].join('\n');
        return `${head}: ${cur.tps.toFixed(1)} tok/s${dlines.length ? `\n${dlines.join(' · ')}` : ''}`;
    };

    const permTooltip = (): string => {
        const L = layoutNow();
        const tail = '点击切换（自动批准 / 需要询问）';
        if (autoApprove === null) return `工具权限: 未知\n${tail}`;
        const title = autoApprove ? '自动批准所有工具请求' : '需要询问（高风险命令会弹确认）';
        if (L === 'v1' || L === 'v4') {
            return fitLines([
                '工具权限',
                SEP,
                `${autoApprove ? '● 已开启' : '○ 未开启'} · ${title}`,
                `security.autoApproveToolRequests = ${autoApprove}`,
                SEP,
                tail,
            ]);
        }
        if (L === 'v2') {
            return [`工具权限 ${bar(autoApprove ? 100 : 0, 6)} ${autoApprove ? '自动' : '询问'}`, title, '点击切换'].join('\n');
        }
        return `权限: ${autoApprove ? '自动' : '询问'}（${tail}）`;
    };

    const usageTooltip = (): string => {
        const L = layoutNow();
        const u = activeUsage();
        if (!u) return '用量: 还没有数据（发一条消息后更新）';
        const c = usageCosts(u);
        const est = !u.pricing;
        const ctxPct = u.contextPercent;
        const ctxLine =
            ctxPct !== null && u.contextWindow
                ? `${ctxPct.toFixed(1)}% · ${cFmt(u.contextTokens ?? 0)} / ${cFmt(u.contextWindow)}`
                : null;
        const priceLine = u.pricing
            ? `输入 $${u.pricing.input ?? 0} · 输出 $${u.pricing.output ?? 0}${u.pricing.cacheRead != null ? ` · 缓存 $${u.pricing.cacheRead}` : ''} / 1M`
            : `无官方定价，按 $${FALLBACK_PER_M}/1M 估算`;
        if (L === 'v1' || L === 'v4') {
            const lines: string[] = [];
            lines.push('用量 · 本线程累计');
            lines.push(SEP);
            if (ctxLine) lines.push(`上下文 ${ctxLine}`);
            lines.push(SEP);
            lines.push(`输入  ${padR(cFmt(u.inputTokens), 7)} ${costFmt(c.inputCost)}`);
            lines.push(`输出  ${padR(cFmt(u.outputTokens), 7)} ${costFmt(c.outputCost)}`);
            lines.push(`缓存  ${padR(cFmt(u.cachedInputTokens), 7)} ${costFmt(c.cacheReadCost)}`);
            lines.push(`合计  ${padR(cFmt(u.totalTokens), 7)} ${costFmt(c.totalCost)}${est ? '（估）' : ''}`);
            lines.push(SEP);
            lines.push(`定价/1M: ${priceLine}`);
            lines.push(`${u.messageCount} 条消息`);
            return fitLines(lines);
        }
        if (L === 'v2') {
            const lines: string[] = [];
            lines.push(`用量 ${cFmt(u.totalTokens)} · ${costFmt(c.totalCost)}${est ? '(估)' : ''}`);
            if (ctxPct !== null && u.contextWindow) {
                lines.push(`上下文 ${bar(ctxPct, 10)} ${ctxPct.toFixed(1)}%  ${cFmt(u.contextTokens ?? 0)}/${cFmt(u.contextWindow)}`);
            }
            lines.push(`输入 ${cFmt(u.inputTokens)} · 输出 ${cFmt(u.outputTokens)} · 缓存 ${cFmt(u.cachedInputTokens)}`);
            lines.push(`成本 入 ${costFmt(c.inputCost)} · 出 ${costFmt(c.outputCost)} · 缓 ${costFmt(c.cacheReadCost)}`);
            lines.push(`定价/1M: ${priceLine}`);
            return lines.join('\n');
        }
        const lines: string[] = [];
        lines.push(`用量 ${cFmt(u.totalTokens)} · ${costFmt(c.totalCost)}${est ? '(估)' : ''}`);
        if (ctxLine) lines.push(`上下文 ${ctxLine}`);
        lines.push(`定价 ${priceLine}`);
        return lines.join('\n');
    };

    const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

    const quotaTooltip = (): string => {
        const L = layoutNow();
        if (quotaError) return trunc(`Magpie 额度: 获取失败（${quotaError}）`, 120);
        if (!quotas.length) return 'Magpie 额度: 暂无数据';
        const onlyProviders = activeProviders();
        const errs: string[] = [];
        for (const row of quotas) {
            if (onlyProviders.length && !onlyProviders.includes(row.provider)) continue;
            if (row.error) errs.push(`⚠ ${row.provider}: ${trunc(String(row.error), 44)}`);
        }
        if (L === 'v1' || L === 'v4') {
            const lines: string[] = [];
            lines.push('Magpie 额度 · 剩余最低优先');
            lines.push(SEP);
            if (!summaries.length) lines.push('（当前筛选下没有可显示的窗口）');
            const w = Math.max(4, ...summaries.map((sm) => sm.provider.length));
            for (const sm of summaries) {
                if (sm.remaining === null) {
                    lines.push(`💰 ${padR(sm.provider, w)} ${sm.balance ?? ''}`);
                    continue;
                }
                const pct = Math.round(sm.remaining);
                const disp = sm.windowDisplay ? ` · ${trunc(sm.windowDisplay, 18)}` : '';
                lines.push(`${dot(sm.remaining)} ${padR(sm.provider, w)} ${padR(pct + '%', 4)}${disp}`);
            }
            if (errs.length) {
                lines.push(SEP);
                lines.push(...errs);
            }
            lines.push(SEP);
            lines.push('点击看明细 / 选择显示范围');
            return fitLines(lines);
        }
        if (L === 'v2') {
            const lines: string[] = [];
            lines.push('Magpie 额度');
            if (!summaries.length) lines.push('（当前筛选下没有可显示的窗口）');
            const w = Math.max(4, ...summaries.map((sm) => Math.min(13, sm.provider.length)));
            for (const sm of summaries) {
                if (sm.remaining === null) {
                    lines.push(`${padR(trunc(sm.provider, w), w)} 💰 ${sm.balance ?? ''}`);
                    continue;
                }
                const pct = Math.round(sm.remaining);
                const disp = sm.windowDisplay ? `  ${trunc(sm.windowDisplay, 16)}` : '';
                lines.push(`${padR(trunc(sm.provider, w), w)} ${bar(sm.remaining, 8)} ${padR(pct + '%', 4)}${disp}`);
            }
            lines.push(...errs);
            lines.push('点击看明细 / 选择显示范围');
            return lines.join('\n');
        }
        const lines: string[] = [];
        lines.push('Magpie 额度');
        const low = summaries.slice(0, 3);
        const labelOf = (sm: ProviderSummary) =>
            sm.remaining === null ? `${sm.provider} ${sm.balance ?? ''}`.trim() : `${sm.provider} ${Math.round(sm.remaining)}%`;
        if (low.length) lines.push(low.map(labelOf).join(' · '));
        if (summaries.length > 3) {
            const rest = summaries.slice(3);
            const numRest = rest.filter((sm) => sm.remaining !== null);
            const balRest = rest.filter((sm) => sm.remaining === null);
            const parts: string[] = [];
            if (numRest.length) parts.push(`其余 ${numRest.length} 个 ≥ ${Math.round(Math.min(...numRest.map((sm) => sm.remaining as number)))}%`);
            if (balRest.length) parts.push(balRest.map(labelOf).join(' · '));
            if (parts.length) lines.push(parts.join(' · '));
        }
        lines.push(...errs);
        return lines.join('\n');
    };

    // ── render ─────────────────────────────────────────────
    let itemsShown = false;

    const applyItem = (it: any, text: string, tooltip: string) => {
        if (it.text !== text) it.text = text;
        if (it.tooltip !== tooltip) it.tooltip = tooltip;
    };

    const refreshItems = () => {
        // tps
        const cur = currentTps();
        applyItem(items.tps, cur ? cur.live ? `⚡ ${cur.tps > 0 ? Math.round(cur.tps) : '…'} tps…` : `⚡ ${Math.round(cur.tps)} tps` : '⚡ — tps', tpsTooltip());

        // quota
        let quotaText = '额度 —';
        if (quotaError) {
            quotaText = '额度 离线';
        } else if (summaries.length) {
            const max = Math.max(0, settings.get<number>('magpieStatus.maxProviders', 2));
            const shown = summaries
                .slice(0, max)
                .map((sm) =>
                    sm.remaining === null
                        ? `${shortName(sm.provider)} ${sm.balance ?? ''}`.trim()
                        : `${shortName(sm.provider)} ${Math.round(sm.remaining)}%`
                );
            quotaText = `额度 ${shown.join(' · ')}`;
        }
        applyItem(items.quota, quotaText, quotaTooltip());

        // permission
        applyItem(items.perm, autoApprove === null ? '权限 ?' : autoApprove ? '权限 自动' : '权限 询问', permTooltip());

        // usage（本线程 token 累计 + 成本）
        const uu = activeUsage();
        let usageText = '用量 —';
        if (uu) {
            const uc = usageCosts(uu);
            usageText = `用量 ${cFmt(uu.totalTokens)}${uc ? ` · ${costShort(uc.totalCost)}` : ''}`;
        }
        applyItem(items.ctx, usageText, usageTooltip());

        if (!itemsShown) {
            items.tps.show();
            items.quota.show();
            items.perm.show();
            items.ctx.show();
            itemsShown = true;
        }
    };

    // ── data loading ───────────────────────────────────────
    const refreshQuotas = async () => {
        try {
            const data = await fetchJson(`${baseUrl()}/v1/magpie/quotas`);
            quotas = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
            summaries = summarize(quotas);
            quotaError = null;
        } catch (err: any) {
            quotaError = String(err?.message ?? err);
        }
        refreshItems();
    };

    const refreshPermission = async () => {
        try {
            const s = await fetchJson(`http://127.0.0.1:${almaPort()}/api/settings`, 4000);
            const v = s?.security?.autoApproveToolRequests;
            autoApprove = typeof v === 'boolean' ? v : null;
        } catch {
            // keep previous value
        }
        refreshItems();
    };

    // PUT /api/settings 需要完整对象：先 GET，改字段，再整体 PUT 回去
    const setAutoApprove = async (val: boolean): Promise<boolean> => {
        try {
            const url = `http://127.0.0.1:${almaPort()}/api/settings`;
            const st = await fetchJson(url, 5000);
            st.security = { ...(st.security ?? {}), autoApproveToolRequests: val };
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 5000);
            try {
                const res = await fetch(url, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(st),
                    signal: ctrl.signal,
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
            } finally {
                clearTimeout(t);
            }
            autoApprove = val;
            refreshItems();
            return true;
        } catch (e: any) {
            logger.warn(`setAutoApprove failed: ${e}`);
            ui.showNotification(`修改权限失败: ${e?.message ?? e}`, { type: 'error' });
            return false;
        }
    };

    // ── tps lookup ─────────────────────────────────────────
    const usageFromApi = async (threadId: string, messageId?: string, attempts = 8): Promise<any | null> => {
        const url = `http://127.0.0.1:${almaPort()}/api/threads/${encodeURIComponent(threadId)}/messages`;
        for (let attempt = 0; attempt < attempts; attempt++) {
            try {
                const arr = await fetchJson(url, 4000);
                const list: any[] = Array.isArray(arr) ? arr : (arr?.messages ?? []);
                for (let i = list.length - 1; i >= 0; i--) {
                    const rec = list[i];
                    const u = rec?.metadata?.usage;
                    if (!u || typeof u.tokensPerSecond !== 'number') continue;
                    if (messageId) {
                        const mid = rec?.message?.id ?? rec?.id;
                        if (mid && mid !== messageId && !String(rec?.id ?? '').endsWith(messageId)) continue;
                    }
                    return u;
                }
            } catch (e) {
                logger.debug(`usage API failed: ${e}`);
            }
            await new Promise((r) => setTimeout(r, 500));
        }
        return null;
    };

    const fetchUsage = async (tid: string) => {
        try {
            const apiBase = `http://127.0.0.1:${almaPort()}`;
            const [msgsRes, threadRes] = await Promise.all([
                fetchJson(`${apiBase}/api/threads/${encodeURIComponent(tid)}/messages`, 5000),
                fetchJson(`${apiBase}/api/threads/${encodeURIComponent(tid)}`, 5000),
            ]);
            const list: any[] = Array.isArray(msgsRes) ? msgsRes : msgsRes?.messages ?? [];
            let inputTokens = 0;
            let outputTokens = 0;
            let cachedInputTokens = 0;
            let totalTokens = 0;
            let messageCount = 0;
            for (const r of list) {
                const u = r?.metadata?.usage;
                if (!u) continue;
                inputTokens += u.inputTokens ?? 0;
                outputTokens += u.outputTokens ?? 0;
                cachedInputTokens += u.cachedInputTokens ?? 0;
                totalTokens += u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
                messageCount++;
            }
            let pricing: UsageTotals['pricing'] = null;
            let contextPercent: number | null = null;
            let contextTokens: number | null = null;
            let contextWindow: number | null = null;
            const model: string = typeof threadRes?.model === 'string' ? threadRes.model : '';
            if (model) {
                const ci = model.indexOf(':');
                const providerId = ci >= 0 ? model.slice(0, ci) : '';
                const modelId = ci >= 0 ? model.slice(ci + 1) : model;
                if (pricingByModel.has(model)) {
                    pricing = pricingByModel.get(model);
                } else {
                    try {
                        const provs = await fetchJson(`${apiBase}/api/providers`, 4000);
                        const arr: any[] = Array.isArray(provs) ? provs : provs?.providers ?? provs?.data ?? [];
                        const p = arr.find((x: any) => x?.id === providerId);
                        const am = (p?.availableModels as any[] | undefined)?.find((m: any) => m?.id === modelId);
                        pricing = am?.capabilities?.pricing ?? am?.capabilityOverrides?.pricing ?? null;
                        if (pricing) pricingByModel.set(model, pricing);
                    } catch {}
                }
                try {
                    const cu = await fetchJson(
                        `${apiBase}/api/threads/${encodeURIComponent(tid)}/context-usage?model=${encodeURIComponent(model)}`,
                        4000
                    );
                    if (cu && typeof cu.usagePercent === 'number') {
                        contextPercent = cu.usagePercent;
                        contextTokens = cu.totalTokens ?? null;
                        contextWindow = cu.contextWindow ?? null;
                    }
                } catch {}
            }
            usageByThread.set(tid, {
                inputTokens,
                outputTokens,
                cachedInputTokens,
                totalTokens,
                messageCount,
                pricing,
                contextPercent,
                contextTokens,
                contextWindow,
            });
            refreshItems();
        } catch (e) {
            logger.debug(`usage fetch failed: ${e}`);
        }
    };

    const turnStartByThread = new Map<string, number>();
    const willSend = events.on('chat.message.willSend', (input: any) => {
        if (!input?.threadId) return;
        turnStartByThread.set(input.threadId, Date.now());
    });

    const recordTps = (threadId: string, info: TpsInfo) => {
        tpsByThread.set(threadId, info);
        logger.info(`didReceive: TPS=${info.tps.toFixed(1)} ${info.detail ?? ''}`);
        refreshItems();
    };

    const didReceive = events.on('chat.message.didReceive', async (input: any) => {
        try {
            const threadId: string | undefined = input?.threadId;
            if (!threadId) return;
            let u: any = input?.message?.metadata?.usage ?? null;

            if (!u || typeof u.tokensPerSecond !== 'number') {
                u = await usageFromApi(threadId, input?.message?.id);
            }

            if (u && typeof u.tokensPerSecond === 'number') {
                recordTps(threadId, { tps: u.tokensPerSecond, detail: describeUsage(u) || null });
            } else {
                // 兜底：wall time 估算
                const t0 = turnStartByThread.get(threadId);
                const outTok = input?.response?.usage?.completionTokens;
                if (t0 && typeof outTok === 'number' && outTok > 0) {
                    const secs = Math.max(0.001, (Date.now() - t0) / 1000);
                    recordTps(threadId, {
                        tps: outTok / secs,
                        detail: `≈${fmtInt(outTok)} tok / ${secs.toFixed(1)}s（无 metadata，按耗时估算）`,
                    });
                }
            }
            setTimeout(() => {
                if (threadId) void fetchUsage(threadId);
            }, 400);
        } catch (e) {
            logger.warn(`didReceive: ${e}`);
        }
    });

    // ── live TPS：生成中轮询最新一条 assistant 消息的 reasoning/text 增长，估算实时 tok/s ──
    const estTokens = (str: string): number => {
        let cjk = 0;
        let other = 0;
        for (const ch of str) {
            const cp = ch.codePointAt(0) ?? 0;
            if ((cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xff00 && cp <= 0xffef)) cjk++;
            else other++;
        }
        return Math.round(cjk + other / 4);
    };

    const liveTextOf = (rec: any): string => {
        const parts = rec?.message?.parts;
        if (!Array.isArray(parts)) return '';
        let out = '';
        for (const p of parts) {
            if (!p || typeof p !== 'object') continue;
            if (p.type !== 'text' && p.type !== 'reasoning' && p.type !== 'thinking') continue;
            if (typeof p.text === 'string') out += p.text;
        }
        return out;
    };

    const fetchLastMessage = async (tid: string): Promise<any | null> => {
        const base = `http://127.0.0.1:${almaPort()}/api/threads/${encodeURIComponent(tid)}/messages`;
        const pg = await fetchJson(`${base}?page=1&limit=1&offset=0`, 1500);
        const total = Number(pg?.total ?? 0);
        if (!total) return null;
        const last = await fetchJson(`${base}?page=1&limit=1&offset=${total - 1}`, 1500);
        return last?.messages?.[0] ?? null;
    };

    type LiveSample = { t: number; tok: number };
    const liveByThread = new Map<
        string,
        { samples: LiveSample[]; lastTok: number; lastChangeAt: number; lastTps: number }
    >();
    let livePolling = false;

    const fetchGeneratingThreadId = async (): Promise<string | null> => {
        try {
            const arr = await fetchJson(`http://127.0.0.1:${almaPort()}/api/threads`, 1500);
            const list: any[] = Array.isArray(arr) ? arr : arr?.threads ?? [];
            const g = list.find((t: any) => t?.isGenerating);
            return g?.id ?? null;
        } catch {
            return null;
        }
    };

    const settleLive = async (tid: string) => {
        const cur = tpsByThread.get(tid);
        if (!cur?.live) return;
        const u = await usageFromApi(tid, undefined, 3);
        if (u && typeof u.tokensPerSecond === 'number') {
            tpsByThread.set(tid, { tps: u.tokensPerSecond, detail: describeUsage(u) || null });
        } else {
            tpsByThread.set(tid, { tps: cur.tps, detail: cur.detail });
        }
        refreshItems();
    };

    const liveTick = async () => {
        if (livePolling) return;
        livePolling = true;
        try {
            let tid = activeThreadId;
            let running = false;
            if (tid) {
                const st = await fetchJson(
                    `http://127.0.0.1:${almaPort()}/api/threads/${encodeURIComponent(tid)}/run-status?reply=1`,
                    1500
                );
                running = !!(st?.busy || st?.state === 'running');
            }
            if (!running) {
                const gid = await fetchGeneratingThreadId();
                if (gid) {
                    tid = gid;
                    running = true;
                }
            }
            if (!running || !tid) {
                liveTid = null;
                if (liveByThread.size) {
                    const ids = [...liveByThread.keys()];
                    liveByThread.clear();
                    for (const k of ids) await settleLive(k);
                }
                return;
            }
            liveTid = tid;
            const now = Date.now();
            const rec = await fetchLastMessage(tid);
            const tok = estTokens(liveTextOf(rec));
            let ls = liveByThread.get(tid);
            if (!ls || tok < ls.lastTok) {
                ls = { samples: [], lastTok: 0, lastChangeAt: now, lastTps: 0 };
                liveByThread.set(tid, ls);
            }
            if (tok !== ls.lastTok) {
                ls.lastTok = tok;
                ls.lastChangeAt = now;
            }
            ls.samples.push({ t: now, tok });
            while (ls.samples.length > 2 && now - ls.samples[0].t > 5000) ls.samples.shift();
            let tps = 0;
            if (ls.samples.length >= 2) {
                const a = ls.samples[0];
                const b = ls.samples[ls.samples.length - 1];
                const dt = (b.t - a.t) / 1000;
                if (dt >= 0.7 && b.tok > a.tok) tps = (b.tok - a.tok) / dt;
            }
            if (tps > 0) ls.lastTps = tps;
            const stalled = now - ls.lastChangeAt > 2500;
            const shown = stalled ? ls.lastTps : tps > 0 ? tps : 0;
            tpsByThread.set(tid, {
                tps: shown,
                detail: stalled
                    ? `生成中 · 已输出 ≈${fmtInt(tok)} tok · 等待输出…`
                    : `生成中 · 已输出 ≈${fmtInt(tok)} tok（按流式文本实时估算）`,
                live: true,
            });
            refreshItems();
        } catch {
            /* ignore transient poll errors */
        } finally {
            livePolling = false;
        }
    };
    const liveTimer = setInterval(() => void liveTick(), 500);

    const activated = events.on('thread.activated', async (input: any) => {
        const threadId: string | undefined = input?.threadId;
        if (!threadId) return;
        activeThreadId = threadId;
        refreshItems();
        void fetchUsage(threadId);
        if (!tpsByThread.has(threadId)) {
            const u = await usageFromApi(threadId, undefined, 1);
            if (u && typeof u.tokensPerSecond === 'number') {
                tpsByThread.set(threadId, { tps: u.tokensPerSecond, detail: describeUsage(u) || null });
                refreshItems();
            }
        }
    });

    // ── pickers（三套布局风格）────────────────────────────────
    let namesForPick: string[] = [];

    const windowMinRemaining = (name: string): number | null => {
        let min: number | null = null;
        for (const row of quotas) {
            for (const w of row.windows ?? []) {
                if (w.name !== name || typeof w.remaining !== 'number') continue;
                min = min === null ? w.remaining : Math.min(min, w.remaining);
            }
        }
        return min;
    };

    const cycleLayout = async () => {
        const cur = layoutNow();
        const idx = LAYOUTS.findIndex((l) => l.id === cur);
        const next = LAYOUTS[(idx + 1) % LAYOUTS.length];
        try {
            await (settings as any).update('magpieStatus.layout', next.label);
            ui.showNotification(`布局已切换: ${next.label}`, { type: 'success' });
        } catch (e) {
            logger.warn(`layout switch failed: ${e}`);
            ui.showNotification(`布局切换失败: ${e}`, { type: 'error' });
        }
        refreshItems();
    };
    const cycleLayoutCmd = commands.register('magpieStatus.cycleLayout', cycleLayout);

    const togglePickList = async (
        kind: 'provider' | 'window',
        title: string,
        getSel: () => string[],
        setSel: (v: string[]) => Promise<void>
    ) => {
        for (;;) {
            const L = layoutNow();
            const sel = getSel();
            const isAll = sel.length === 0;
            const current = isAll ? '全部' : sel.join(', ');
            const pctOf = (n: string): number | null => {
                if (kind === 'provider') {
                    const sm = summaries.find((x) => x.provider === n);
                    return sm ? sm.remaining : null;
                }
                return windowMinRemaining(n);
            };
            const itemsList: any[] = [];
            if (L === 'v1') {
                itemsList.push({ label: '✔ 完成', description: `当前: ${current}`, value: '__done__' });
                itemsList.push({ label: `${isAll ? '✓ ' : '　'}全部（不筛选）`, description: isAll ? '当前' : '', value: '__all__' });
                for (const n of namesForPick) {
                    const on = sel.includes(n);
                    itemsList.push({ label: `${on ? '✓ ' : '　'}${n}`, description: on ? '当前已选' : '', value: n });
                }
            } else if (L === 'v2' || L === 'v4') {
                itemsList.push({ label: '✔ 完成', description: `${sel.length} 项 · 当前: ${current}`, value: '__done__' });
                itemsList.push({ label: `${isAll ? '✓ ' : '　'}全部（不筛选）`, description: isAll ? '当前' : '', value: '__all__' });
                for (const n of namesForPick) {
                    const on = sel.includes(n);
                    const pct = pctOf(n);
                    const bal = kind === 'provider' ? summaries.find((x) => x.provider === n)?.balance : undefined;
                    itemsList.push({
                        label: `${on ? '✓ ' : '　'}${n}`,
                        description: pct === null ? (bal ? `💰 ${bal}` : '') : `${bar(pct, 8)} ${Math.round(pct)}%`,
                        value: n,
                    });
                }
            } else {
                itemsList.push({ label: '✔ 完成', description: current, value: '__done__' });
                itemsList.push({ label: isAll ? '✓ 全部' : '· 全部', value: '__all__' });
                for (const n of namesForPick) {
                    itemsList.push({ label: `${sel.includes(n) ? '✓' : '·'} ${n}`, value: n });
                }
            }

            const raw: any = await ui.showQuickPick(itemsList, {
                title: L === 'v3' ? `${title}（${sel.length ? `${sel.length} 项` : '全部'}）` : `${title}（点一下切换，Esc 结束）`,
                placeholder: `当前: ${current}`,
            });
            const picked = Array.isArray(raw) ? raw[0] : raw;
            if (picked === undefined || picked === null || picked === '__done__') break;
            let next: string[];
            if (picked === '__all__') next = [];
            else next = sel.includes(picked) ? sel.filter((x) => x !== picked) : [...sel, picked];
            await setSel(next);
            summaries = summarize(quotas);
            refreshItems();
        }
    };

    const runPickProviders = async () => {
        await refreshQuotas();
        namesForPick = [...new Set(quotas.map((r) => r.provider))].sort();
        if (!namesForPick.length) {
            ui.showNotification('没有拿到 provider 列表', { type: 'warning' });
            return;
        }
        await togglePickList(
            'provider',
            '选择要显示的 Provider',
            () => selectedProviders,
            async (v) => {
                selectedProviders = v;
                await storage.local.set('selectedProviders', selectedProviders);
            }
        );
        ui.showNotification(
            selectedProviders.length ? `已选 provider: ${selectedProviders.join(', ')}` : 'Provider: 显示全部',
            { type: 'success' }
        );
    };

    const runPickWindows = async () => {
        await refreshQuotas();
        namesForPick = [...new Set(quotas.flatMap((r) => (r.windows ?? []).map((w) => w.name)))].sort();
        if (!namesForPick.length) {
            ui.showNotification('没有拿到窗口列表', { type: 'warning' });
            return;
        }
        await togglePickList(
            'window',
            '选择要显示的额度窗口',
            () => selectedWindows,
            async (v) => {
                selectedWindows = v;
                await storage.local.set('selectedWindows', selectedWindows);
            }
        );
        ui.showNotification(
            selectedWindows.length ? `已选窗口: ${selectedWindows.join(', ')}` : '窗口: 显示全部',
            { type: 'success' }
        );
    };

    // ── commands ───────────────────────────────────────────
    const openQuotas = async () => {
        await refreshQuotas();
        await refreshPermission();
        if (quotaError) {
            ui.showNotification(`Magpie 额度获取失败: ${quotaError}`, { type: 'warning' });
            return;
        }
        const L = layoutNow();
        const selProvTxt = selectedProviders.join(', ') || '全部';
        const selWinTxt = selectedWindows.join(', ') || '全部';
        const itemsList: any[] = [];

        const curLabel = LAYOUTS.find((l) => l.id === L)?.label ?? 'v1 分区卡片';
        if (L === 'v1') {
            itemsList.push({ label: '⚙ 选择显示的 Provider…', description: selProvTxt, value: '__pickProviders__' });
            itemsList.push({ label: '⚙ 选择显示的额度窗口…', description: selWinTxt, value: '__pickWindows__' });
            itemsList.push({ label: '⟳ 刷新额度', value: '__refresh__' });
            itemsList.push({ label: `🎨 布局: ${curLabel}`, description: '点击切换', value: '__cycleLayout__' });
        } else if (L === 'v2' || L === 'v4') {
            itemsList.push({ label: '⚙ Provider', description: selProvTxt, value: '__pickProviders__' });
            itemsList.push({ label: '⚙ 窗口', description: selWinTxt, value: '__pickWindows__' });
            itemsList.push({ label: '⟳ 刷新', value: '__refresh__' });
            itemsList.push({ label: `🎨 布局: ${curLabel}`, description: '点击切换', value: '__cycleLayout__' });
        } else {
            itemsList.push({ label: `⚙ Provider · ${selProvTxt}`, value: '__pickProviders__' });
            itemsList.push({ label: `⚙ 窗口 · ${selWinTxt}`, value: '__pickWindows__' });
            itemsList.push({ label: '⟳ 刷新', value: '__refresh__' });
            itemsList.push({ label: `🎨 布局: ${curLabel}`, value: '__cycleLayout__' });
        }

        for (const row of quotas) {
            const who = [row.plan, row.user].filter(Boolean).join(' · ');
            if (row.error) {
                if (L === 'v1') {
                    itemsList.push({ label: `🔴 ${row.provider}${who ? ` · ${who}` : ''}`, description: '⚠ 出错', detail: row.error, value: `${row.provider}:error` });
                } else if (L === 'v2' || L === 'v4') {
                    itemsList.push({ label: `⚠ ${row.provider}${row.plan ? ` · ${row.plan}` : ''}`, description: '出错 · 点击看原因', detail: row.error, value: `${row.provider}:error` });
                } else {
                    itemsList.push({ label: `⚠ ${row.provider} 出错`, detail: row.error, value: `${row.provider}:error` });
                }
                continue;
            }
            const rowWins = row.windows ?? [];
            if (!rowWins.length) {
                if (row.balance) {
                    const detail = [row.readAt ? `读取于: ${row.readAt}` : '', row.name ? `服务: ${row.name}` : ''].filter(Boolean).join('  |  ');
                    if (L === 'v1') {
                        itemsList.push({ label: `💰 ${row.provider}${who ? ` · ${who}` : ''} — 余额`, description: row.balance, detail: detail || undefined, value: `${row.provider}:balance` });
                    } else if (L === 'v2' || L === 'v4') {
                        itemsList.push({ label: `${row.provider} · 余额`, description: `💰 ${row.balance}`, detail: detail || undefined, value: `${row.provider}:balance` });
                    } else {
                        itemsList.push({ label: `${row.provider} ${row.balance}`, detail: detail || undefined, value: `${row.provider}:balance` });
                    }
                }
                continue;
            }
            for (const w of rowWins) {
                const pct = typeof w.remaining === 'number' ? Math.round(w.remaining) : null;
                const left = typeof w.remaining === 'number' ? `余 ${fmtPct(w.remaining)}` : '';
                const used = typeof w.used === 'number' ? `${fmtPct(w.used)} 已用` : '';
                const detail = [
                    w.resetsAt ? `重置时间: ${w.resetsAt}` : '',
                    w.limit !== undefined ? `额度上限: ${w.limit}${w.unit ? ' ' + w.unit : ''}` : '',
                    row.name ? `服务: ${row.name}` : '',
                ]
                    .filter(Boolean)
                    .join('  |  ');
                if (L === 'v1') {
                    itemsList.push({
                        label: `${pct === null ? '●' : dot(pct)} ${row.provider}${who ? ` · ${who}` : ''} — ${w.name}`,
                        description: [left, used, w.display].filter(Boolean).join(' · '),
                        detail: detail || undefined,
                        value: `${row.provider}:${w.name}`,
                    });
                } else if (L === 'v2' || L === 'v4') {
                    itemsList.push({
                        label: `${bar(pct ?? 0, 10)} ${padR(pct === null ? '?' : pct + '%', 4)} ${row.provider} · ${w.name}`,
                        description: [w.display, used, row.user].filter(Boolean).join(' · '),
                        detail: detail || undefined,
                        value: `${row.provider}:${w.name}`,
                    });
                } else {
                    itemsList.push({
                        label: `${row.provider} ${pct === null ? '—' : pct + '%'} · ${w.name}`,
                        description: [w.display, row.user].filter(Boolean).join(' · ') || undefined,
                        detail: detail || undefined,
                        value: `${row.provider}:${w.name}`,
                    });
                }
            }
        }

        const title = `Magpie 额度 · ${new Date().toLocaleTimeString()}`;
        const placeholder =
            L === 'v1' ? '选一个看详情 · ⚙ 改显示范围 · 🎨 换布局 · Esc 关闭' : L === 'v2' || L === 'v4' ? '选一项看详情 · Esc 关闭' : '选一项看详情';
        const picked = await ui.showQuickPick(itemsList, { title, placeholder });
        if (picked === '__pickProviders__') return runPickProviders();
        if (picked === '__pickWindows__') return runPickWindows();
        if (picked === '__refresh__') {
            await refreshQuotas();
            await refreshPermission();
            ui.showNotification('Magpie 额度已刷新', { type: 'success' });
            return;
        }
        if (picked === '__cycleLayout__') {
            await cycleLayout();
            return openQuotas();
        }
        if (typeof picked === 'string' && picked && !picked.endsWith(':error')) {
            ui.showNotification(`已选择: ${picked}`, { type: 'info' });
        }
    };
    const showQuotas = commands.register('magpieStatus.showQuotas', openQuotas);

    const openUsage = async () => {
        if (activeThreadId) await fetchUsage(activeThreadId);
        const L = layoutNow();
        const u = activeUsage();
        const itemsList: any[] = [{ label: '⟳ 刷新用量', value: '__refresh__' }];
        if (!u) {
            itemsList.push({ label: '还没有数据（发一条消息后更新）', value: '__info__' });
        } else {
            const c = usageCosts(u);
            const est = !u.pricing;
            const ctxPct = u.contextPercent;
            if (L === 'v1') {
                if (ctxPct !== null && u.contextWindow) {
                    itemsList.push({
                        label: `上下文 ${ctxPct.toFixed(1)}% · ${cFmt(u.contextTokens ?? 0)} / ${cFmt(u.contextWindow)}`,
                        description: '当前上下文窗口',
                        value: '__info__',
                    });
                }
                itemsList.push({ label: `输入 ${cFmt(u.inputTokens)}`, description: costFmt(c.inputCost), value: '__info__' });
                itemsList.push({ label: `输出 ${cFmt(u.outputTokens)}`, description: costFmt(c.outputCost), value: '__info__' });
                itemsList.push({ label: `缓存 ${cFmt(u.cachedInputTokens)}`, description: costFmt(c.cacheReadCost), value: '__info__' });
                itemsList.push({ label: `合计 ${cFmt(u.totalTokens)}`, description: `${costFmt(c.totalCost)}${est ? '（估算）' : ''}`, value: '__info__' });
                itemsList.push({
                    label: 'Pricing/1M',
                    description: u.pricing
                        ? `输入 $${u.pricing.input ?? 0} · 输出 $${u.pricing.output ?? 0}${u.pricing.cacheRead != null ? ` · 缓存 $${u.pricing.cacheRead}` : ''}`
                        : `无官方定价 · 按 $${FALLBACK_PER_M}/1M 估算`,
                    value: '__info__',
                });
                itemsList.push({ label: `${u.messageCount} 条消息`, value: '__info__' });
            } else if (L === 'v2' || L === 'v4') {
                itemsList.push({
                    label: ctxPct !== null ? `${bar(ctxPct, 10)} ${ctxPct.toFixed(1)}%` : '—',
                    description: u.contextWindow ? `上下文 · ${cFmt(u.contextTokens ?? 0)} / ${cFmt(u.contextWindow)}` : '上下文',
                    value: '__info__',
                });
                itemsList.push({
                    label: `${cFmt(u.totalTokens)} tokens · ${costFmt(c.totalCost)}${est ? ' 估算' : ''}`,
                    description: `输入 ${cFmt(u.inputTokens)} · 输出 ${cFmt(u.outputTokens)} · 缓存 ${cFmt(u.cachedInputTokens)}`,
                    value: '__info__',
                });
                itemsList.push({
                    label: `成本 入 ${costFmt(c.inputCost)} · 出 ${costFmt(c.outputCost)} · 缓 ${costFmt(c.cacheReadCost)}`,
                    value: '__info__',
                });
                itemsList.push({
                    label: `定价/1M ${u.pricing ? `$${u.pricing.input ?? 0} / $${u.pricing.output ?? 0} / $${u.pricing.cacheRead ?? 0}` : '—'}`,
                    description: u.pricing ? '' : `无官方定价 · 按 $${FALLBACK_PER_M}/1M 估算`,
                    value: '__info__',
                });
            } else {
                itemsList.push({
                    label: `上下文 ${ctxPct !== null ? ctxPct.toFixed(1) + '%' : '—'} · ${cFmt(u.totalTokens)} tokens`,
                    value: '__info__',
                });
                itemsList.push({ label: `成本 ${costFmt(c.totalCost)}${est ? '（估算）' : ''}`, value: '__info__' });
                itemsList.push({
                    label: `定价/1M ${u.pricing ? `入 $${u.pricing.input ?? 0} · 出 $${u.pricing.output ?? 0} · 缓 $${u.pricing.cacheRead ?? 0}` : '—'}`,
                    description: u.pricing ? '' : `无官方定价 · 按 $${FALLBACK_PER_M}/1M 估算`,
                    value: '__info__',
                });
            }
        }
        const picked = await ui.showQuickPick(itemsList, {
            title: '用量 · 本线程',
            placeholder: '选「⟳ 刷新用量」刷新，Esc 关闭',
        });
        if (picked === '__refresh__') return openUsage();
    };
    const showUsageCmd = commands.register('magpieStatus.showUsage', openUsage);

    const pickProvidersCmd = commands.register('magpieStatus.pickProviders', runPickProviders);
    const pickWindowsCmd = commands.register('magpieStatus.pickWindows', runPickWindows);

    const togglePermissionCmd = commands.register('magpieStatus.togglePermission', async () => {
        await refreshPermission();
        const L = layoutNow();
        let arr: any[];
        if (L === 'v1') {
            arr = [
                {
                    label: `${autoApprove === true ? '●' : '○'} 自动批准所有工具请求`,
                    description: autoApprove === true ? '当前' : '',
                    detail: 'security.autoApproveToolRequests = true',
                    value: 'auto',
                },
                {
                    label: `${autoApprove === false ? '●' : '○'} 需要询问（高风险命令会弹确认）`,
                    description: autoApprove === false ? '当前' : '',
                    detail: 'security.autoApproveToolRequests = false',
                    value: 'ask',
                },
            ];
        } else if (L === 'v2' || L === 'v4') {
            arr = [
                {
                    label: `${bar(autoApprove === true ? 100 : 0, 6)} 自动`,
                    description: autoApprove === true ? '当前 · 自动批准所有工具请求' : '自动批准所有工具请求',
                    value: 'auto',
                },
                {
                    label: `${bar(autoApprove === false ? 100 : 0, 6)} 询问`,
                    description: autoApprove === false ? '当前 · 高风险命令会弹确认' : '高风险命令会弹确认',
                    value: 'ask',
                },
            ];
        } else {
            arr = [
                { label: `自动批准${autoApprove === true ? ' · 当前' : ''}`, value: 'auto' },
                { label: `需要询问${autoApprove === false ? ' · 当前' : ''}`, value: 'ask' },
            ];
        }
        const picked = await ui.showQuickPick(arr, {
            title: L === 'v3' ? '工具权限' : '工具权限模式（选一个即生效）',
            placeholder: '自动 / 询问',
        });
        if (picked === undefined) return;
        const want = picked === 'auto';
        if (want === autoApprove) {
            ui.showNotification('权限模式没有变化', { type: 'info' });
            return;
        }
        const ok = await setAutoApprove(want);
        if (ok) {
            ui.showNotification(want ? '已切换: 自动批准所有工具请求' : '已切换: 需要询问', { type: 'success' });
        }
    });

    const refreshCmd = commands.register('magpieStatus.refresh', async () => {
        await refreshQuotas();
        await refreshPermission();
        ui.showNotification('Magpie 额度已刷新', { type: 'success' });
    });

    // ── init ──────────────────────────────────────────────
    refreshItems();
    void refreshQuotas();
    void refreshPermission();
    void (context as any).chat
        ?.getActiveThread?.()
        .then((t: any) => {
            const id = t?.id ?? t?.threadId;
            if (id && !activeThreadId) {
                activeThreadId = id;
                refreshItems();
                void fetchUsage(id);
            }
        })
        .catch(() => {});

    const intervalMs = Math.max(10, settings.get<number>('magpieStatus.refreshSec', 60)) * 1000;
    timer = setInterval(() => {
        void refreshQuotas();
        void refreshPermission();
        if (activeThreadId) void fetchUsage(activeThreadId);
    }, intervalMs);

    const settingsSub = settings.onDidChange?.(() => {
        summaries = summarize(quotas);
        if (alignNow() !== items.alignment) {
            try { items.tps.dispose(); items.quota.dispose(); items.perm.dispose(); items.ctx.dispose(); } catch {}
            items = buildItems();
            itemsShown = false;
        }
        refreshItems();
    });

    return {
        dispose() {
            if (timer) clearInterval(timer);
            if (liveTimer) clearInterval(liveTimer);
            try { didReceive.dispose(); } catch {}
            try { willSend.dispose(); } catch {}
            try { activated.dispose(); } catch {}
            try { showQuotas.dispose(); } catch {}
            try { pickProvidersCmd.dispose(); } catch {}
            try { pickWindowsCmd.dispose(); } catch {}
            try { togglePermissionCmd.dispose(); } catch {}
            try { cycleLayoutCmd.dispose(); } catch {}
            try { showUsageCmd.dispose(); } catch {}
            try { refreshCmd.dispose(); } catch {}
            try { settingsSub?.dispose(); } catch {}
            try { items.tps.dispose(); items.quota.dispose(); items.perm.dispose(); items.ctx.dispose(); } catch {}
            logger.info('Magpie Status plugin deactivated');
        },
    };
}
