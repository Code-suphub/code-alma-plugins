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
    let barProviders: string[] = [];
    let providerWindows: Record<string, string[]> = {};
    try {
        selectedProviders = (await storage.local.get<string[]>('selectedProviders')) ?? [];
        selectedWindows = (await storage.local.get<string[]>('selectedWindows')) ?? [];
        barProviders = (await storage.local.get<string[]>('barProviders')) ?? [];
        providerWindows = (await storage.local.get<Record<string, string[]>>('providerWindows')) ?? {};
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
        breakdown?: any;
    };
    const usageByThread = new Map<string, UsageTotals>();
    const pricingByModel = new Map<string, any | null>();
    let activeThreadId: string | null = null;
    let liveTid: string | null = null;
    let autoApprove: boolean | null = null;
    let notificationSound: boolean | null = null;
    let soundEffects: boolean | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;

    const currentTps = (): TpsInfo | null => (activeThreadId ? tpsByThread.get(activeThreadId) ?? null : null);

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
        if (typeof u.outputTokens === 'number') lines.push(`输出 ${fmtInt(u.outputTokens)} tok`);
        if (typeof u.streamingDurationMs === 'number') lines.push(`流式 ${fmtDur(u.streamingDurationMs)}`);
        if (typeof u.peakTokensPerSecond === 'number') lines.push(`峰值 ${u.peakTokensPerSecond.toFixed(0)} t/s`);
        if (typeof u.timeToFirstTokenMs === 'number') lines.push(`首 token ${fmtDur(u.timeToFirstTokenMs)}`);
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
            const pw = providerWindows[row.provider];
            const ws = (row.windows ?? [])
                .filter((w) => typeof w.remaining === 'number')
                .filter((w) => !onlyWindows.length || onlyWindows.includes(w.name))
                .filter((w) => !pw || !pw.length || pw.includes(w.name));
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
        if (!cur) return 'TPS: 还没有数据（发一条消息或正在生成时更新）';
        const head = cur.live ? '实时 TPS（估算）' : '上一轮 TPS';
        const dlines = (cur.detail ?? '').split('\n').filter(Boolean);
        if (L === 'v1' || L === 'v4') return fitLines([head, SEP, `${cur.tps.toFixed(1)} t/s`, ...dlines]);
        if (L === 'v2') return [head, `${cur.tps.toFixed(1)} t/s`, ...dlines.map((l) => `  ${l}`)].join('\n');
        return `${head}: ${cur.tps.toFixed(1)} t/s${dlines.length ? `\n${dlines.join('\n')}` : ''}`;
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

    const CTX_STYLE: Record<string, { label: string; emoji: string; color: string }> = {
        tools: { label: '工具', emoji: '🟦', color: '#3b82f6' },
        skills: { label: '技能', emoji: '🟩', color: '#22c55e' },
        mcp: { label: 'MCP', emoji: '🟧', color: '#f59e0b' },
        rest: { label: '系统+对话', emoji: '🟪', color: '#a855f7' },
        free: { label: '空闲', emoji: '⬛', color: 'rgba(128,128,128,.28)' },
    };
    const CTX_CELLS = 100;
    const buildCtxComp = (u: UsageTotals, cells = CTX_CELLS) => {
        const win = u.contextWindow ?? 0;
        if (!win) return null;
        const used = Math.max(0, u.contextTokens ?? 0);
        const b: any = (u as any).breakdown;
        const segs: { key: string; tokens: number; count: number; servers: string[] }[] = b
            ? [
                  { key: 'tools', tokens: b.tools, count: b.toolsCount, servers: [] },
                  { key: 'skills', tokens: b.skills, count: b.skillCount, servers: [] },
                  { key: 'mcp', tokens: b.mcp, count: b.mcpCount, servers: b.mcpServers ?? [] },
                  { key: 'rest', tokens: b.rest, count: 0, servers: [] },
              ]
            : [{ key: 'rest', tokens: used, count: 0, servers: [] }];
        const free = Math.max(0, win - segs.reduce((a, sg) => a + sg.tokens, 0));
        const all = [...segs, { key: 'free', tokens: free, count: 0, servers: [] as string[] }];
        const total = all.reduce((a, sg) => a + sg.tokens, 0) || 1;
        const n = cells;
        const rawCounts = all.map((sg) => (sg.tokens / total) * n);
        const counts = rawCounts.map((v) => Math.floor(v));
        let rem = n - counts.reduce((a, c) => a + c, 0);
        const order = rawCounts
            .map((v, i) => ({ i, frac: v - Math.floor(v) }))
            .sort((a, b) => b.frac - a.frac);
        for (const o of order) {
            if (rem <= 0) break;
            counts[o.i]++;
            rem--;
        }
        // 每个非空分类至少占 1 格（从空闲/最大者借）
        for (let i = 0; i < all.length - 1; i++) {
            if (all[i].tokens > 0 && counts[i] === 0) {
                let donor = all.length - 1;
                if (counts[donor] <= 0) donor = counts.indexOf(Math.max(...counts));
                if (donor !== i && counts[donor] > 1) {
                    counts[donor]--;
                    counts[i]++;
                }
            }
        }
        const grid: string[] = [];
        for (let i = 0; i < all.length; i++) for (let j = 0; j < counts[i]; j++) grid.push(all[i].key);
        const items = all
            .filter((sg) => sg.tokens > 0)
            .map((sg) => ({
                key: sg.key,
                label: CTX_STYLE[sg.key].label,
                emoji: CTX_STYLE[sg.key].emoji,
                color: CTX_STYLE[sg.key].color,
                tokens: sg.tokens,
                count: sg.count,
                servers: sg.servers,
                pct: Math.round((sg.tokens / win) * 1000) / 10,
            }));
        return { cells, grid, items };
    };

    const usageTooltip = (): string => {
        const u = activeUsage();
        if (!u) return '用量: 还没有数据（发一条消息后更新）';
        const c = usageCosts(u);
        const est = !u.pricing;
        const pr = u.pricing;
        const price = (v: any) => (pr ? `$${v ?? 0}` : '—');
        const lines: string[] = [];
        lines.push('用量 · 本线程累计');
        lines.push(SEP);
        if (u.contextPercent !== null && u.contextWindow) {
            lines.push(`上下文 ${u.contextPercent.toFixed(1)}% · ${cFmt(u.contextTokens ?? 0)} / ${cFmt(u.contextWindow)}`);
        }
        const comp = buildCtxComp(u, 40);
        if (comp) {
            const perRow = 10;
            for (let i = 0; i < comp.grid.length; i += perRow) {
                lines.push(comp.grid.slice(i, i + perRow).map((k: string) => CTX_STYLE[k].emoji).join(''));
            }
            for (const it of comp.items as any[]) {
                const extra =
                    it.key === 'free'
                        ? ''
                        : it.count > 0
                        ? ` · ${it.count} 个${it.servers && it.servers.length ? ` ${it.servers.join(', ')}` : ''}`
                        : '';
                lines.push(`${it.emoji} ${it.label} ≈${fmtCompact(it.tokens, numDec())} · ${it.pct}%${extra}`);
            }
        }
        lines.push(SEP);
        const rows: [string, string, string, string][] = [
            ['项目', '用量', '单价/1M', '成本'],
            ['输入', cFmt(u.inputTokens), price(pr?.input), costFmt(c.inputCost)],
            ['输出', cFmt(u.outputTokens), price(pr?.output), costFmt(c.outputCost)],
            ['缓存', cFmt(u.cachedInputTokens), price(pr?.cacheRead), costFmt(c.cacheReadCost)],
            ['合计', cFmt(u.totalTokens), '', `${costFmt(c.totalCost)}${est ? '（估）' : ''}`],
        ];
        const padEndW = (str: string, w: number) => str + ' '.repeat(Math.max(0, w - dispWidth(str)));
        const padStartW = (str: string, w: number) => ' '.repeat(Math.max(0, w - dispWidth(str))) + str;
        const w0 = Math.max(...rows.map((r) => dispWidth(r[0])));
        const w1 = Math.max(...rows.map((r) => dispWidth(r[1])));
        const w2 = Math.max(...rows.map((r) => dispWidth(r[2])));
        const w3 = Math.max(...rows.map((r) => dispWidth(r[3])));
        for (const r of rows) {
            lines.push(`${padEndW(r[0], w0)}  ${padStartW(r[1], w1)}  ${padStartW(r[2], w2)}  ${padStartW(r[3], w3)}`);
        }
        lines.push(SEP);
        lines.push(`${u.messageCount} 条消息${est ? ` · 无官方定价，按 $${FALLBACK_PER_M}/1M 估算` : ''}`);
        return fitLines(lines, 40);
    };

    const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

    const providerWindowsDetail = () => {
        const onlyProviders = activeProviders();
        const onlyWindows = activeWindows();
        const map = new Map<string, { provider: string; worstPct: number | null; wins: Map<string, { name: string; pct: number }>; balance?: string }>();
        for (const row of quotas) {
            if (onlyProviders.length && !onlyProviders.includes(row.provider)) continue;
            const pw = providerWindows[row.provider];
            let entry = map.get(row.provider);
            if (!entry) {
                entry = { provider: row.provider, worstPct: null, wins: new Map() };
                map.set(row.provider, entry);
            }
            if (row.balance) entry.balance = row.balance;
            for (const w of row.windows ?? []) {
                if (typeof w.remaining !== 'number') continue;
                if (onlyWindows.length && !onlyWindows.includes(w.name)) continue;
                if (pw && pw.length && !pw.includes(w.name)) continue;
                const prev = entry.wins.get(w.name);
                if (!prev || (w.remaining as number) < prev.pct) {
                    entry.wins.set(w.name, { name: w.name, pct: w.remaining as number });
                }
            }
        }
        const arr = [...map.values()]
            .map((e) => {
                const wins = [...e.wins.values()];
                const worst = wins.length ? wins.reduce((a, b) => (b.pct < a.pct ? b : a)) : null;
                return { provider: e.provider, balance: e.balance, wins, worstPct: worst ? worst.pct : null };
            })
            .filter((x) => x.wins.length || x.balance);
        arr.sort((a, b) => {
            if (a.worstPct === null && b.worstPct === null) return a.provider.localeCompare(b.provider);
            if (a.worstPct === null) return 1;
            if (b.worstPct === null) return -1;
            return a.worstPct - b.worstPct;
        });
        return arr;
    };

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
        const padEndW = (str: string, n: number) => str + ' '.repeat(Math.max(0, n - dispWidth(str)));
        if (L === 'v1' || L === 'v4') {
            const lines: string[] = [];
            lines.push('Magpie 额度 · 剩余最低优先');
            lines.push(SEP);
            const det = providerWindowsDetail();
            if (!det.length) lines.push('（当前筛选下没有可显示的窗口）');
            const w = Math.max(4, ...det.map((d) => d.provider.length));
            for (const d of det) {
                if (!d.wins.length || d.worstPct === null) {
                    lines.push(`💰 ${padEndW(d.provider, w)} ${d.balance ?? ''}`.trimEnd());
                    continue;
                }
                lines.push(`${dot(d.worstPct)} ${d.provider}`);
                const ww = Math.max(...d.wins.map((x) => dispWidth(x.name)));
                for (const win of d.wins) {
                    lines.push(`   ${padEndW(win.name, ww)}  ${padR(Math.round(win.pct) + '%', 4)}`.trimEnd());
                }
            }
            if (errs.length) {
                lines.push(SEP);
                lines.push(...errs);
            }
            lines.push(SEP);
            lines.push('点击看明细 / 选择显示范围');
            return fitLines(lines, 34);
        }
        if (L === 'v2') {
            const lines: string[] = [];
            lines.push('Magpie 额度');
            const det = providerWindowsDetail();
            if (!det.length) lines.push('（当前筛选下没有可显示的窗口）');
            const w = Math.max(4, ...det.map((d) => Math.min(13, d.provider.length)));
            for (const d of det) {
                if (!d.wins.length || d.worstPct === null) {
                    lines.push(`${padR(trunc(d.provider, w), w)} 💰 ${d.balance ?? ''}`);
                    continue;
                }
                lines.push(`${padR(trunc(d.provider, w), w)} ${bar(d.worstPct, 8)}`.trimEnd());
                const ww = Math.max(...d.wins.map((x) => dispWidth(x.name)));
                for (const win of d.wins) {
                    lines.push(`   ${padEndW(win.name, ww)} ${bar(win.pct, 6)} ${padR(Math.round(win.pct) + '%', 4)}`);
                }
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
    const visMap = new WeakMap<any, boolean>();
    const setVis = (it: any, on: boolean) => {
        if (visMap.get(it) === on) return;
        visMap.set(it, on);
        try { on ? it.show() : it.hide(); } catch {}
    };
    const showFlag = (key: string): boolean => settings.get<boolean>(`magpieStatus.${key}`, true) !== false;

    const wrapTooltip = (text: string, maxW = 30): string => {
        const out: string[] = [];
        for (const line of text.split('\n')) {
            if (dispWidth(line) <= maxW || !line.includes(' · ')) {
                out.push(line);
                continue;
            }
            const parts = line.split(' · ');
            let cur = '';
            for (const part of parts) {
                const cand = cur ? `${cur} · ${part}` : part;
                if (cur && dispWidth(cand) > maxW) {
                    out.push(cur);
                    cur = part;
                } else {
                    cur = cand;
                }
            }
            if (cur) out.push(cur);
        }
        return out.join('\n');
    };

    const applyItem = (it: any, text: string, tooltip: string) => {
        const tip = wrapTooltip(tooltip);
        if (it.text !== text) it.text = text;
        if (it.tooltip !== tip) it.tooltip = tip;
    };

    const refreshItems = () => {
        // tps
        const cur = currentTps();
        applyItem(items.tps, cur && cur.tps > 0 ? `TPS: ${cur.tps.toFixed(1)} t/s` : 'TPS: —', tpsTooltip());

        // quota
        let quotaText = '额度 —';
        if (quotaError) {
            quotaText = '额度 离线';
        } else if (summaries.length) {
            let picked: ProviderSummary[] = [];
            if (barProviders.length) {
                const set = new Set(barProviders);
                picked = summaries.filter((sm) => set.has(sm.provider));
            }
            if (!picked.length) {
                const maxRaw = Number(settings.get<number>('magpieStatus.maxProviders', 2));
                const max = Math.max(0, Math.min(8, Number.isFinite(maxRaw) ? Math.round(maxRaw) : 2));
                picked = max > 0 ? summaries.slice(0, max) : [];
            }
            const shown = picked.map((sm) =>
                sm.remaining === null
                    ? `${shortName(sm.provider)} ${sm.balance ?? ''}`.trim()
                    : `${shortName(sm.provider)} ${Math.round(sm.remaining)}%`
            );
            quotaText = shown.length ? `额度 ${shown.join(' · ')}` : '额度';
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

        setVis(items.tps, showFlag('showTps'));
        setVis(items.quota, showFlag('showQuota'));
        setVis(items.perm, showFlag('showPermission'));
        setVis(items.ctx, showFlag('showUsage'));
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
            notificationSound = s?.general?.notificationSound !== false;
            soundEffects = s?.chat?.soundEffects?.enabled !== false;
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

    const setSoundSetting = async (which: 'notificationSound' | 'soundEffects', val: boolean): Promise<boolean> => {
        try {
            const url = `http://127.0.0.1:${almaPort()}/api/settings`;
            const st = await fetchJson(url, 5000);
            if (which === 'notificationSound') {
                st.general = { ...(st.general ?? {}), notificationSound: val };
                notificationSound = val;
            } else {
                const ch = st.chat ?? (st.chat = {});
                ch.soundEffects = { ...(ch.soundEffects ?? {}), enabled: val };
                soundEffects = val;
            }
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
            refreshItems();
            return true;
        } catch (e: any) {
            logger.warn(`setSoundSetting failed: ${e}`);
            ui.showNotification(`修改声音设置失败: ${e?.message ?? e}`, { type: 'error' });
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

    const approxTokens = (str: string): number => {
        let cjk = 0;
        for (const ch of str) {
            const cp = ch.codePointAt(0) ?? 0;
            if ((cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x20000 && cp <= 0x2ffff)) cjk++;
        }
        return Math.round(cjk + (str.length - cjk) / 4);
    };
    let defsCacheAt = 0;
    let toolDefs = new Map<string, { tokens: number; kind: 'builtin' | 'mcp'; server?: string }>();
    let skillDefs = new Map<string, { tokens: number }>();
    const loadContextDefs = async () => {
        if (toolDefs.size && Date.now() - defsCacheAt < 120000) return;
        try {
            const apiBase = `http://127.0.0.1:${almaPort()}`;
            const [tl, ml, sk] = await Promise.all([
                fetchJson(`${apiBase}/api/tools/list`, 5000).catch(() => null),
                fetchJson(`${apiBase}/api/mcp-client/tools`, 5000).catch(() => null),
                fetchJson(`${apiBase}/api/skills`, 5000).catch(() => null),
            ]);
            const map = new Map<string, { tokens: number; kind: 'builtin' | 'mcp'; server?: string }>();
            for (const t of tl?.tools ?? []) {
                const tokens = approxTokens(JSON.stringify({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? {} }));
                map.set(String(t.name), { tokens, kind: 'builtin' });
            }
            for (const t of ml?.tools ?? []) {
                const tokens = approxTokens(JSON.stringify({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? {} }));
                const info = { tokens, kind: 'mcp' as const, server: t.serverName || 'mcp' };
                if (t.id) map.set(String(t.id), info);
                if (t.name && !map.has(String(t.name))) map.set(String(t.name), info);
            }
            toolDefs = map;
            const sm = new Map<string, { tokens: number }>();
            for (const sk2 of sk?.skills ?? []) {
                if (sk2.enabled === false) continue;
                const tokens = approxTokens(`${sk2.name}: ${sk2.description ?? ''}`);
                if (sk2.name) sm.set(String(sk2.name), { tokens });
                if (sk2.id) sm.set(String(sk2.id), { tokens });
            }
            skillDefs = sm;
            defsCacheAt = Date.now();
        } catch {}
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
            let lastBreak: { tools: string[]; skills: string[] } | null = null;
            for (const r of list) {
                const u = r?.metadata?.usage;
                if (u) {
                    inputTokens += u.inputTokens ?? 0;
                    outputTokens += u.outputTokens ?? 0;
                    cachedInputTokens += u.cachedInputTokens ?? 0;
                    totalTokens += u.totalTokens ?? (u.inputTokens ?? 0) + (u.outputTokens ?? 0);
                    messageCount++;
                }
                const md = r?.metadata;
                if (md && (Array.isArray(md.loadedTools) || Array.isArray(md.autoSelectedSkillNames))) {
                    lastBreak = {
                        tools: Array.isArray(md.loadedTools) ? md.loadedTools.filter((x: any) => typeof x === 'string') : [],
                        skills: Array.isArray(md.autoSelectedSkillNames)
                            ? md.autoSelectedSkillNames.filter((x: any) => typeof x === 'string')
                            : [],
                    };
                }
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
            let breakdown: any = null;
            if (contextTokens !== null && lastBreak && (lastBreak.tools.length || lastBreak.skills.length)) {
                await loadContextDefs();
                let toolsTok = 0;
                let toolsCount = 0;
                let mcpTok = 0;
                let mcpCount = 0;
                const mcpServers = new Set<string>();
                for (const name of lastBreak.tools) {
                    const d = toolDefs.get(name);
                    if (!d) continue;
                    if (d.kind === 'mcp') {
                        mcpTok += d.tokens;
                        mcpCount++;
                        if (d.server) mcpServers.add(d.server);
                    } else {
                        toolsTok += d.tokens;
                        toolsCount++;
                    }
                }
                let skillTok = 0;
                let skillCount = 0;
                for (const sn of lastBreak.skills) {
                    const d = skillDefs.get(sn);
                    if (!d) continue;
                    skillTok += d.tokens;
                    skillCount++;
                }
                const rest = Math.max(0, contextTokens - toolsTok - mcpTok - skillTok);
                breakdown = {
                    tools: toolsTok,
                    toolsCount,
                    mcp: mcpTok,
                    mcpCount,
                    mcpServers: [...mcpServers],
                    skills: skillTok,
                    skillCount,
                    rest,
                };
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
                breakdown,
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
                    ? `生成中\n已输出 ≈${fmtInt(tok)} tok\n等待输出`
                    : `生成中\n已输出 ≈${fmtInt(tok)} tok\n按流式文本实时估算`,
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

    let panel: any = null;
    let panelFocus: string | null = null;

    const openPanel = (focus?: string) => {
        panelFocus = focus ?? null;
        if (panel) {
            try { panel.show(); } catch (e) { logger.warn(`panel.show failed: ${e}`); }
        }
        void pushPanelState(focus);
    };

    const runPickProviders = async () => {
        await refreshQuotas();
        openPanel('provider');
    };

    const runPickWindows = async () => {
        await refreshQuotas();
        openPanel('window');
    };

    const openQuotas = async () => {
        await refreshQuotas();
        await refreshPermission();
        openPanel('quota');
    };
    const showQuotas = commands.register('magpieStatus.showQuotas', openQuotas);

    const openUsage = async () => {
        if (activeThreadId) await fetchUsage(activeThreadId);
        await refreshPermission();
        openPanel('usage');
    };
    const showUsageCmd = commands.register('magpieStatus.showUsage', openUsage);

    const pickProvidersCmd = commands.register('magpieStatus.pickProviders', runPickProviders);
    const pickWindowsCmd = commands.register('magpieStatus.pickWindows', runPickWindows);

    const togglePermissionCmd = commands.register('magpieStatus.togglePermission', async () => {
        await refreshPermission();
        openPanel('permission');
    });

    const refreshCmd = commands.register('magpieStatus.refresh', async () => {
        await refreshQuotas();
        await refreshPermission();
        ui.showNotification('Magpie 额度已刷新', { type: 'success' });
    });

    // ── settings panel ─────────────────────────────────────
    const buildPanelState = () => {
        const names = [...new Set(quotas.map((r) => r.provider))].sort();
        const wnames = [...new Set(quotas.flatMap((r) => (r.windows ?? []).map((w) => w.name)))].sort();
        const selP0 = activeProviders().filter((n) => names.includes(n));
        const selW0 = activeWindows().filter((n) => wnames.includes(n));
        const pInfo = (n: string) => {
            let bal: string | undefined;
            let pct: number | null = null;
            for (const r of quotas) {
                if (r.provider !== n) continue;
                if (r.balance) bal = r.balance;
                for (const w of r.windows ?? []) {
                    if (typeof w.remaining === 'number') pct = pct === null ? w.remaining : Math.min(pct, w.remaining);
                }
            }
            return { bal, pct };
        };
        const winsOf = (prov: string) => {
            const seen = new Map<string, number | null>();
            for (const r of quotas) {
                if (r.provider !== prov) continue;
                for (const w of r.windows ?? []) {
                    if (typeof w.remaining !== 'number') continue;
                    const prev = seen.get(w.name);
                    seen.set(w.name, prev === undefined || prev === null ? w.remaining : Math.min(prev, w.remaining));
                }
            }
            return [...seen.entries()].map(([name, pct]) => ({ name, pct }));
        };
        const wPct = (n: string): number | null => {
            let pct: number | null = null;
            for (const r of quotas) for (const w of r.windows ?? []) {
                if (w.name === n && typeof w.remaining === 'number') pct = pct === null ? w.remaining : Math.min(pct, w.remaining);
            }
            return pct;
        };
        const u = activeUsage();
        let usage: any = null;
        if (u) {
            const c = usageCosts(u);
            const pr = u.pricing;
            const price = (v: any) => (pr ? `$${v ?? 0}` : '*');
            usage = {
                rows: [
                    { name: '输入', tokens: cFmt(u.inputTokens), price: price(pr?.input), cost: costFmt(c.inputCost) },
                    { name: '输出', tokens: cFmt(u.outputTokens), price: price(pr?.output), cost: costFmt(c.outputCost) },
                    { name: '缓存', tokens: cFmt(u.cachedInputTokens), price: price(pr?.cacheRead), cost: costFmt(c.cacheReadCost) },
                    { name: '合计', tokens: cFmt(u.totalTokens), price: '', cost: costFmt(c.totalCost), total: true },
                ],
                contextPercent: u.contextPercent,
                contextTokens: u.contextTokens !== null ? cFmt(u.contextTokens ?? 0) : null,
                contextWindow: u.contextWindow !== null ? cFmt(u.contextWindow) : null,
                messages: u.messageCount,
                estimated: !pr,
                fallbackPerM: FALLBACK_PER_M,
                breakdown: (u as any).breakdown ?? null,
                comp: buildCtxComp(u),
            };
        }
        return {
            type: 'state',
            updated: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
            error: quotaError || null,
            providers: names.map((n) => {
                const i = pInfo(n);
                const wins = winsOf(n);
                return i.pct !== null ? { name: n, pct: i.pct, windows: wins } : { name: n, bal: i.bal ?? '', windows: wins };
            }),
            windows: wnames.map((n) => ({ name: n, pct: wPct(n) })),
            selectedProviders: selP0.length ? selP0 : names.slice(),
            selectedWindows: selW0.length ? selW0 : wnames.slice(),
            providerWindows: (() => {
                const out: Record<string, string[]> = {};
                for (const n of names) {
                    const pw = providerWindows[n];
                    const allW = winsOf(n).map((w) => w.name);
                    if (pw && pw.length && pw.length < allW.length) out[n] = pw.filter((x) => allW.includes(x));
                }
                return out;
            })(),
            layouts: LAYOUTS.map((l) => ({ id: l.id, label: l.label })),
            layout: layoutNow(),
            autoApprove,
            notificationSound: notificationSound !== false,
            soundEffects: soundEffects !== false,
            showTps: showFlag('showTps'),
            showUsage: showFlag('showUsage'),
            showQuota: showFlag('showQuota'),
            showPermission: showFlag('showPermission'),
            maxProviders: Math.max(0, Math.min(8, Math.round(Number(settings.get<number>('magpieStatus.maxProviders', 2)) || 0))),
            barProviders: barProviders.slice(),
            decimals: numDec(),
            costDecimals: costDec(),
            usage,
        };
    };

    const pushPanelState = async (focus?: string) => {
        if (!panel) return;
        try {
            const st: any = buildPanelState();
            if (focus) st.focus = focus;
            panel.postMessage(st);
        } catch (e) {
            logger.warn(`panel state failed: ${e}`);
        }
    };

    const applyPanelSave = async (msg: any) => {
        const names = [...new Set(quotas.map((r) => r.provider))].sort();
        const wnames = [...new Set(quotas.flatMap((r) => (r.windows ?? []).map((w) => w.name)))].sort();
        let nextP: string[] = Array.isArray(msg.providers) ? msg.providers.filter((x: any) => typeof x === 'string') : [];
        if (nextP.length >= names.length) nextP = [];
        selectedProviders = nextP;
        try {
            await storage.local.set('selectedProviders', selectedProviders);
        } catch (e) {
            logger.warn(`save selection failed: ${e}`);
        }
        if (Array.isArray(msg.windows)) {
            let nextW: string[] = msg.windows.filter((x: any) => typeof x === 'string');
            if (nextW.length >= wnames.length) nextW = [];
            selectedWindows = nextW;
            try {
                await storage.local.set('selectedWindows', selectedWindows);
            } catch (e) {
                logger.warn(`save windows failed: ${e}`);
            }
        }
        // per-provider window selection
        const winAll: Record<string, string[]> = {};
        for (const r of quotas) {
            if (!r.provider) continue;
            const arr = winAll[r.provider] ?? (winAll[r.provider] = []);
            for (const w of r.windows ?? []) {
                if (typeof w.remaining === 'number' && !arr.includes(w.name)) arr.push(w.name);
            }
        }
        const nextPW: Record<string, string[]> = {};
        if (msg.providerWindows && typeof msg.providerWindows === 'object') {
            for (const prov of Object.keys(msg.providerWindows)) {
                const raw = msg.providerWindows[prov];
                const sel: string[] = Array.isArray(raw) ? raw.filter((x: any) => typeof x === 'string') : [];
                const allW = winAll[prov] ?? [];
                if (sel.length && sel.length < allW.length) {
                    const kept = sel.filter((x) => allW.includes(x));
                    if (kept.length) nextPW[prov] = kept;
                }
            }
        }
        if (JSON.stringify(nextPW) !== JSON.stringify(providerWindows)) {
            providerWindows = nextPW;
            try {
                await storage.local.set('providerWindows', providerWindows);
            } catch (e) {
                logger.warn(`save providerWindows failed: ${e}`);
            }
        }
        if (typeof msg.layout === 'string') {
            const lay = LAYOUTS.find((l) => l.id === msg.layout);
            if (lay && lay.id !== layoutNow()) {
                try {
                    await (settings as any).update('magpieStatus.layout', lay.label);
                } catch (e) {
                    logger.warn(`layout save failed: ${e}`);
                }
            }
        }
        if (typeof msg.autoApprove === 'boolean' && msg.autoApprove !== autoApprove) {
            await setAutoApprove(msg.autoApprove);
        }
        if (typeof msg.notificationSound === 'boolean' && msg.notificationSound !== (notificationSound !== false)) {
            await setSoundSetting('notificationSound', msg.notificationSound);
        }
        if (typeof msg.soundEffects === 'boolean' && msg.soundEffects !== (soundEffects !== false)) {
            await setSoundSetting('soundEffects', msg.soundEffects);
        }
        const upd = async (key: string, val: any) => {
            try {
                await (settings as any).update(key, val);
            } catch (e) {
                logger.warn(`setting ${key} save failed: ${e}`);
            }
        };
        for (const k of ['showTps', 'showUsage', 'showQuota', 'showPermission']) {
            if (typeof msg[k] === 'boolean' && msg[k] !== showFlag(k)) await upd(`magpieStatus.${k}`, msg[k]);
        }
        if (Array.isArray(msg.barProviders)) {
            const nextBar = msg.barProviders.filter((x: any) => typeof x === 'string');
            if (nextBar.join('\u0000') !== barProviders.join('\u0000')) {
                barProviders = nextBar;
                try {
                    await storage.local.set('barProviders', barProviders);
                } catch (e) {
                    logger.warn(`barProviders save failed: ${e}`);
                }
            }
        }
        if (typeof msg.maxProviders === 'number' && Number.isFinite(msg.maxProviders)) {
            const v = Math.max(0, Math.min(8, Math.round(msg.maxProviders)));
            if (v !== Math.round(Number(settings.get<number>('magpieStatus.maxProviders', 2)) || 0)) await upd('magpieStatus.maxProviders', v);
        }
        if (typeof msg.decimals === 'number' && Number.isFinite(msg.decimals)) {
            const v = Math.max(0, Math.min(4, Math.round(msg.decimals)));
            if (v !== numDec()) await upd('magpieStatus.decimals', v);
        }
        if (typeof msg.costDecimals === 'number' && Number.isFinite(msg.costDecimals)) {
            const v = Math.max(0, Math.min(6, Math.round(msg.costDecimals)));
            if (v !== costDec()) await upd('magpieStatus.costDecimals', v);
        }
        summaries = summarize(quotas);
        refreshItems();
        try { panel?.hide(); } catch {}
        ui.showNotification('Magpie 设置已保存', { type: 'success' });
    };

    panel = ui.createPanel({ id: 'magpie-settings', title: 'Magpie', icon: PANEL_ICON, html: PANEL_HTML });
    const panelSub = panel.onMessage(async (msg: any) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
            await pushPanelState(panelFocus ?? undefined);
        } else if (msg.type === 'refresh') {
            await refreshQuotas();
            await refreshPermission();
            if (activeThreadId) await fetchUsage(activeThreadId);
            await pushPanelState(panelFocus ?? undefined);
        } else if (msg.type === 'close') {
            try { panel.hide(); } catch {}
        } else if (msg.type === 'save') {
            await applyPanelSave(msg);
        }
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
            try { panelSub?.dispose(); } catch {}
            try { panel?.dispose(); } catch {}
            try { items.tps.dispose(); items.quota.dispose(); items.perm.dispose(); items.ctx.dispose(); } catch {}
            logger.info('Magpie Status plugin deactivated');
        },
    };
}

const PANEL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>';

const PANEL_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; }
  body {
    font-family: var(--alma-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif);
    font-size: 13px;
    line-height: 1.45;
    color: var(--alma-foreground, #e6e6e6);
    background: var(--alma-background, #1b1b1d);
    display: flex; flex-direction: column; height: 100vh;
    -webkit-font-smoothing: antialiased;
  }
  button { font-family: inherit; transition: background .12s ease, border-color .12s ease, color .12s ease, opacity .12s ease; }

  header { padding: 16px 16px 12px; display: flex; align-items: center; gap: 10px; }
  header h1 { font-size: 15px; margin: 0; font-weight: 650; letter-spacing: .01em; }
  header .meta { color: var(--alma-muted-foreground, #8b8f96); font-size: 11px; margin-left: auto; font-variant-numeric: tabular-nums; }
  header button.icon {
    width: 28px; height: 28px; display: inline-flex; align-items: center; justify-content: center;
    background: transparent; border: 1px solid var(--alma-border, #333); color: var(--alma-muted-foreground, #aaa);
    border-radius: 8px; cursor: pointer; font-size: 14px; line-height: 1;
  }
  header button.icon:hover { background: var(--alma-accent, rgba(255,255,255,.06)); color: var(--alma-foreground, #e6e6e6); }

  .tabs {
    display: flex; gap: 3px; margin: 0 16px 14px; padding: 3px;
    background: var(--alma-card, rgba(255,255,255,.04));
    border: 1px solid var(--alma-border, #2f2f33);
    border-radius: 10px;
  }
  .tabs button {
    flex: 1; border: none; background: transparent; color: var(--alma-muted-foreground, #9a9ea6);
    padding: 6px 8px; border-radius: 7px; font-size: 12.5px; cursor: pointer; font-weight: 500;
  }
  .tabs button:hover { color: var(--alma-foreground, #e6e6e6); }
  .tabs button.on { background: var(--alma-primary, #3b82f6); color: var(--alma-primary-foreground, #fff); font-weight: 600; }

  main { flex: 1; overflow-y: auto; padding: 2px 16px 16px; }
  main::-webkit-scrollbar { width: 8px; }
  main::-webkit-scrollbar-thumb { background: var(--alma-border, #3a3a3f); border-radius: 4px; }

  section {
    background: var(--alma-card, rgba(255,255,255,.03));
    border: 1px solid var(--alma-border, #2f2f33);
    border-radius: 12px;
    padding: 12px 14px;
    margin-bottom: 12px;
  }
  section:last-child { margin-bottom: 0; }
  section h2 { font-size: 11.5px; font-weight: 600; color: var(--alma-muted-foreground, #9a9ea6); margin: 0 0 8px; letter-spacing: .03em; }
  .sec-head { display: flex; align-items: center; justify-content: space-between; margin: 0 0 8px; }
  .sec-head h2 { margin: 0; }
  button.link { background: transparent; border: none; color: var(--alma-primary, #6ea8fe); font-size: 11.5px; cursor: pointer; padding: 2px 6px; border-radius: 6px; font-weight: 500; }
  button.link:hover { background: var(--alma-accent, rgba(255,255,255,.06)); text-decoration: underline; }
  .hint { font-size: 11px; color: var(--alma-muted-foreground, #8b8f96); margin: 6px 0 0; line-height: 1.5; }
  .hint-top { margin: 0 0 8px; }

  .list { border: 1px solid var(--alma-border, #2f2f33); border-radius: 10px; overflow: hidden; background: var(--alma-background, transparent); }
  label.row { display: flex; align-items: center; gap: 10px; padding: 8px 12px; cursor: pointer; border-bottom: 1px solid var(--alma-border, #2a2a2e); }
  label.row:last-child { border-bottom: none; }
  label.row:hover { background: var(--alma-accent, rgba(255,255,255,.045)); }
  label.row input[type=checkbox] { width: 15px; height: 15px; accent-color: var(--alma-primary, #6ea8fe); margin: 0; cursor: pointer; flex: none; }
  label.row .name { flex: 1; font-size: 12.5px; }
  label.row .val { color: var(--alma-muted-foreground, #9a9ea6); display: inline-flex; align-items: center; gap: 6px; font-variant-numeric: tabular-nums; font-size: 12px; }
  .pv { border-bottom: 1px solid var(--alma-border, #2a2a2e); }
  .pv:last-child { border-bottom: none; }
  .pv > label.row { border-bottom: none; }
  .subrows { padding: 0 12px 8px 32px; display: flex; flex-wrap: wrap; gap: 4px 12px; }
  .subrows label { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--alma-muted-foreground, #9a9ea6); cursor: pointer; }
  .subrows input[type=checkbox] { width: 13px; height: 13px; accent-color: var(--alma-primary, #6ea8fe); margin: 0; cursor: pointer; }
  .bar { width: 44px; height: 5px; border-radius: 3px; background: rgba(128,128,128,.22); display: inline-block; overflow: hidden; }
  .bar i { display: block; height: 100%; border-radius: 3px; }

  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    border: 1px solid var(--alma-border, #3a3a3f); background: transparent; color: var(--alma-foreground, #ddd);
    padding: 5px 13px; border-radius: 999px; cursor: pointer; font-size: 12px;
  }
  .chip:hover { background: var(--alma-accent, rgba(255,255,255,.06)); }
  .chip.on { background: var(--alma-primary, #3b82f6); color: var(--alma-primary-foreground, #fff); border-color: transparent; font-weight: 600; }

  .field { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--alma-muted-foreground, #9a9ea6); }
  .field + .field { margin-top: 8px; }
  .field input[type=number] {
    width: 60px; padding: 5px 8px; border-radius: 7px;
    border: 1px solid var(--alma-border, #3a3a3f);
    background: var(--alma-background, #1b1b1d);
    color: var(--alma-foreground, #eee); font-size: 12px; font-family: inherit;
    font-variant-numeric: tabular-nums;
  }
  .field input[type=number]:focus { outline: none; border-color: var(--alma-primary, #3b82f6); }

  .utable-wrap { border: 1px solid var(--alma-border, #2f2f33); border-radius: 10px; overflow: hidden; background: var(--alma-background, transparent); }
  table.utable { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
  .utable th { text-align: left; font-weight: 500; color: var(--alma-muted-foreground, #9a9ea6); font-size: 11px; padding: 8px 12px; border-bottom: 1px solid var(--alma-border, #2f2f33); }
  .utable td { padding: 8px 12px; border-bottom: 1px solid var(--alma-border, #2a2a2e); }
  .utable th:not(:first-child), .utable td:not(:first-child) { text-align: right; }
  .utable tbody tr:last-child td { border-bottom: none; }
  .utable tr.total td { font-weight: 650; border-top: 1px solid var(--alma-border, #2f2f33); }

  .ctxrow { display: flex; align-items: center; gap: 8px; margin-top: 12px; font-size: 12px; color: var(--alma-muted-foreground, #9a9ea6); font-variant-numeric: tabular-nums; }
  .ctxbar { flex: 1; height: 6px; border-radius: 3px; background: rgba(128,128,128,.22); overflow: hidden; }
  .ctxbar i { display: block; height: 100%; border-radius: 3px; background: var(--alma-primary, #3b82f6); }

  .ctxgrid { display: grid; grid-template-columns: repeat(20, minmax(0, 1fr)); gap: 3px; margin-top: 12px; }
  .ctxgrid .cell { height: 10px; border-radius: 3px; background: rgba(128,128,128,.18); }
  .ctxlegend {
    margin-top: 10px; border: 1px solid var(--alma-border, #2f2f33); border-radius: 10px;
    background: var(--alma-background, transparent); padding: 2px 12px; font-size: 12px; font-variant-numeric: tabular-nums;
  }
  .ctxlegend .lgrow { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--alma-border, #2a2a2e); }
  .ctxlegend .lgrow:last-child { border-bottom: none; }
  .ctxlegend .sw { width: 10px; height: 10px; border-radius: 3px; flex: none; }
  .ctxlegend .lgname { flex: 1; color: var(--alma-muted-foreground, #9a9ea6); }
  .ctxlegend .lgtok { color: var(--alma-muted-foreground, #9a9ea6); min-width: 48px; text-align: right; }

  .small { font-size: 11px; color: var(--alma-muted-foreground, #8b8f96); margin-top: 8px; }
  .empty { color: var(--alma-muted-foreground, #8b8f96); font-size: 12px; padding: 10px 12px; }
  .err { color: var(--alma-destructive, #f87171); font-size: 12px; margin-bottom: 10px; }

  footer {
    border-top: 1px solid var(--alma-border, #2f2f33); padding: 12px 16px;
    display: flex; align-items: center; gap: 8px;
    background: var(--alma-background, #1b1b1d);
  }
  .spacer { flex: 1; }
  button.btn {
    border: 1px solid var(--alma-border, #3a3a3f); background: var(--alma-card, transparent);
    color: var(--alma-foreground, #e6e6e6); padding: 7px 16px; border-radius: 9px;
    cursor: pointer; font-size: 12.5px; font-weight: 500;
  }
  button.btn:hover { background: var(--alma-accent, rgba(255,255,255,.06)); }
  button.btn.primary { background: var(--alma-primary, #3b82f6); color: var(--alma-primary-foreground, #fff); border-color: transparent; font-weight: 600; }
  button.btn.primary:hover { opacity: .92; }
  button.btn.ghost { border-color: transparent; background: transparent; color: var(--alma-muted-foreground, #9a9ea6); }
  button.btn.ghost:hover { color: var(--alma-foreground, #e6e6e6); background: var(--alma-accent, rgba(255,255,255,.05)); }
</style>
</head>
<body>
<header>
  <h1>Magpie 设置</h1>
  <span class="meta" id="meta"></span>
  <button class="icon" id="refresh" title="刷新额度">⟳</button>
</header>
<nav class="tabs" id="tabs">
  <button data-tab="quota">额度</button>
  <button data-tab="display">展示</button>
  <button data-tab="permission">权限</button>
  <button data-tab="usage">用量</button>
  <button data-tab="sound">声音</button>
</nav>
<main>
  <div class="err" id="err" style="display:none"></div>

  <div class="pane" id="pane-quota">
    <section id="sec-provider">
      <div class="sec-head"><h2>显示的 Provider 与额度窗口</h2><button type="button" class="link" id="allProviders">全选</button></div>
      <p class="hint" style="margin:0 0 8px">勾选要显示的 provider；每个 provider 下面小字是它自己的额度窗口，可单独勾选（全勾或全不勾 = 该 provider 全部窗口）</p>
      <div class="list" id="providers"></div>
    </section>
  </div>

  <div class="pane" id="pane-display" style="display:none">
    <section>
      <h2>状态栏显示项</h2>
      <div class="list" id="showItems"></div>
      <p class="hint">勾选要在输入框下方显示的状态项</p>
    </section>
    <section>
      <h2>额度条显示哪几个</h2>
      <div class="list" id="barProviders"></div>
      <p class="hint">勾选想在状态栏直接显示的 provider；都不勾 = 自动（按剩余 % 从低到高显示，数量见设置里的 maxProviders）</p>
    </section>
    <section>
      <h2>布局风格</h2>
      <div class="chips" id="layouts"></div>
    </section>
    <section>
      <h2>数字小数位</h2>
      <div class="field">
        <span>K/M 缩写</span><input type="number" id="decimals" min="0" max="4" step="1">
        <span style="margin-left:10px">成本 $</span><input type="number" id="costDecimals" min="0" max="6" step="1">
      </div>
      <p class="hint">缩写数字超出的小数位直接舍去</p>
    </section>
  </div>

  <div class="pane" id="pane-permission" style="display:none">
    <section id="sec-permission">
      <h2>工具权限</h2>
      <p class="hint" style="margin:0 0 6px">自动同意 = 工具请求不弹确认直接执行</p>
      <div class="chips" id="perm"></div>
    </section>
  </div>

  <div class="pane" id="pane-usage" style="display:none">
    <section id="sec-usage">
      <h2>本线程用量</h2>
      <div id="usage"></div>
    </section>
  </div>

  <div class="pane" id="pane-sound" style="display:none">
    <section id="sec-sound">
      <h2>声音</h2>
      <div class="list" id="soundItems"></div>
      <p class="hint">通知提示音：通知出现时播放提示音（general.notificationSound）；声音效果：对话/操作音效（chat.soundEffects.enabled）</p>
    </section>
  </div>
</main>
<footer>
  <span class="spacer"></span>
  <button class="btn" id="cancel">取消</button>
  <button class="btn primary" id="done">完成</button>
</footer>
<script>
(function () {
  var state = null;
  var TAB_IDS = ['quota', 'display', 'permission', 'usage', 'sound'];
  var SHOW_KEYS = [
    { key: 'showTps', name: 'TPS' },
    { key: 'showUsage', name: '用量' },
    { key: 'showQuota', name: '额度' },
    { key: 'showPermission', name: '权限' }
  ];
  var SOUND_KEYS = [
    { key: 'notificationSound', name: '通知提示音' },
    { key: 'soundEffects', name: '声音效果' }
  ];
  var draft = {
    providers: {}, providerWindows: {}, layout: 'v1', autoApprove: null,
    showTps: true, showUsage: true, showQuota: true, showPermission: true,
    barProviders: {}, decimals: 1, costDecimals: 4, tab: 'quota',
    notificationSound: true, soundEffects: true
  };
  function byId(id) { return document.getElementById(id); }
  function post(m) { try { alma.postMessage(m); } catch (e) {} }

  function row(item, checked, onChange) {
    var lab = document.createElement('label');
    lab.className = 'row';
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = checked;
    cb.addEventListener('change', function () { onChange(cb.checked); });
    var name = document.createElement('span');
    name.className = 'name';
    name.textContent = item.name;
    lab.appendChild(cb);
    lab.appendChild(name);
    if (typeof item.pct === 'number') {
      var val = document.createElement('span');
      val.className = 'val';
      var bar = document.createElement('span');
      bar.className = 'bar';
      var fill = document.createElement('i');
      fill.style.width = Math.max(0, Math.min(100, item.pct)) + '%';
      fill.style.background = item.pct < 10 ? '#ef4444' : (item.pct < 30 ? '#f59e0b' : '#22c55e');
      bar.appendChild(fill);
      val.appendChild(bar);
      var t = document.createElement('span');
      t.textContent = Math.round(item.pct) + '%';
      val.appendChild(t);
      lab.appendChild(val);
    } else if (item.bal) {
      var val2 = document.createElement('span');
      val2.className = 'val';
      val2.textContent = item.bal;
      lab.appendChild(val2);
    }
    return lab;
  }

  function chip(text, on, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (on ? ' on' : '');
    b.textContent = text;
    b.addEventListener('click', onClick);
    return b;
  }

  function allOf(list, map) {
    if (!list.length) return false;
    for (var i = 0; i < list.length; i++) if (!map[list[i].name]) return false;
    return true;
  }
  function updateAllLabel() {
    if (!state) return;
    byId('allProviders').textContent = allOf(state.providers || [], draft.providers) ? '清空' : '全选';
  }

  function renderTabs() {
    var tb = byId('tabs').children;
    for (var i = 0; i < tb.length; i++) {
      var id = tb[i].getAttribute('data-tab');
      if (id === draft.tab) tb[i].className = 'on'; else tb[i].className = '';
      var pane = byId('pane-' + id);
      if (pane) pane.style.display = id === draft.tab ? '' : 'none';
    }
  }

  function render() {
    if (!state) return;
    byId('meta').textContent = state.updated ? '更新于 ' + state.updated : '';
    var err = byId('err');
    if (state.error) { err.style.display = ''; err.textContent = '额度获取失败: ' + state.error; }
    else { err.style.display = 'none'; }

    var pl = byId('providers'); pl.replaceChildren();
    var ps = state.providers || [];
    ps.forEach(function (it) {
      var wrap = document.createElement('div'); wrap.className = 'pv';
      wrap.appendChild(row(it, !!draft.providers[it.name], function (on) {
        draft.providers[it.name] = on; render();
      }));
      var wins = it.windows || [];
      if (wins.length && draft.providers[it.name]) {
        var sub = document.createElement('div'); sub.className = 'subrows';
        if (!draft.providerWindows[it.name]) {
          draft.providerWindows[it.name] = {};
          wins.forEach(function (w) { draft.providerWindows[it.name][w.name] = true; });
        }
        wins.forEach(function (w) {
          var lab = document.createElement('label');
          var cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = !!draft.providerWindows[it.name][w.name];
          cb.addEventListener('change', function () {
            draft.providerWindows[it.name][w.name] = cb.checked;
          });
          var t = document.createElement('span');
          t.textContent = w.name + (typeof w.pct === 'number' ? ' · ' + Math.round(w.pct) + '%' : '');
          lab.appendChild(cb); lab.appendChild(t); sub.appendChild(lab);
        });
        wrap.appendChild(sub);
      }
      pl.appendChild(wrap);
    });
    if (!ps.length) { var e1 = document.createElement('div'); e1.className = 'empty'; e1.textContent = '暂无 Provider 数据'; pl.appendChild(e1); }

    var sl = byId('showItems'); sl.replaceChildren();
    SHOW_KEYS.forEach(function (sk) {
      sl.appendChild(row({ name: sk.name }, !!draft[sk.key], function (on) { draft[sk.key] = on; }));
    });

    var so = byId('soundItems'); so.replaceChildren();
    SOUND_KEYS.forEach(function (sk) {
      so.appendChild(row({ name: sk.name }, !!draft[sk.key], function (on) { draft[sk.key] = on; }));
    });

    var bl = byId('barProviders'); bl.replaceChildren();
    ps.forEach(function (it) {
      bl.appendChild(row({ name: it.name }, !!draft.barProviders[it.name], function (on) {
        draft.barProviders[it.name] = on;
      }));
    });
    if (!ps.length) { var e4 = document.createElement('div'); e4.className = 'empty'; e4.textContent = '暂无 Provider 数据'; bl.appendChild(e4); }
    byId('decimals').value = String(draft.decimals);
    byId('costDecimals').value = String(draft.costDecimals);

    var lay = byId('layouts'); lay.replaceChildren();
    (state.layouts || []).forEach(function (l) {
      lay.appendChild(chip(l.label, draft.layout === l.id, function () { draft.layout = l.id; render(); }));
    });

    var pm = byId('perm'); pm.replaceChildren();
    pm.appendChild(chip('自动同意', draft.autoApprove === true, function () { draft.autoApprove = true; render(); }));
    pm.appendChild(chip('每次询问', draft.autoApprove === false, function () { draft.autoApprove = false; render(); }));

    var us = byId('usage'); us.replaceChildren();
    var ud = state.usage;
    if (ud && ud.rows) {
      var wrap = document.createElement('div'); wrap.className = 'utable-wrap';
      var tbl = document.createElement('table'); tbl.className = 'utable';
      var thead = document.createElement('thead');
      var trh = document.createElement('tr');
      ['项目', '用量', '单价/1M', '成本'].forEach(function (h) {
        var th = document.createElement('th'); th.textContent = h; trh.appendChild(th);
      });
      thead.appendChild(trh); tbl.appendChild(thead);
      var tb = document.createElement('tbody');
      ud.rows.forEach(function (r) {
        var tr = document.createElement('tr');
        if (r.total) tr.className = 'total';
        [r.name, r.tokens, r.price || '', r.cost || ''].forEach(function (v, idx) {
          var td = document.createElement('td'); td.textContent = String(v); tr.appendChild(td);
        });
        tb.appendChild(tr);
      });
      tbl.appendChild(tb); wrap.appendChild(tbl); us.appendChild(wrap);
      if (typeof ud.contextPercent === 'number') {
        var cr = document.createElement('div'); cr.className = 'ctxrow';
        var ct = document.createElement('span');
        ct.textContent = '上下文 ' + ud.contextPercent.toFixed(1) + '%' + (ud.contextWindow ? ' · ' + (ud.contextTokens || '0') + ' / ' + ud.contextWindow : '');
        var cb = document.createElement('div'); cb.className = 'ctxbar';
        var ci = document.createElement('i'); ci.style.width = Math.max(0, Math.min(100, ud.contextPercent)) + '%';
        cb.appendChild(ci); cr.appendChild(ct); cr.appendChild(cb); us.appendChild(cr);
      }
      if (ud.comp && ud.comp.grid) {
        function fmtTok(v) {
          if (v >= 1000000) return (Math.floor(v / 100000) / 10) + 'M';
          if (v >= 1000) return (Math.floor(v / 100) / 10) + 'K';
          return String(v);
        }
        var cp = ud.comp;
        var grid = document.createElement('div'); grid.className = 'ctxgrid';
        cp.grid.forEach(function (k) {
          var c = document.createElement('div'); c.className = 'cell'; c.setAttribute('data-k', k);
          var st = null;
          (cp.items || []).forEach(function (it) { if (it.key === k) st = it; });
          if (st) c.style.background = st.color;
          grid.appendChild(c);
        });
        us.appendChild(grid);
        var lg = document.createElement('div'); lg.className = 'ctxlegend';
        (cp.items || []).forEach(function (it) {
          var row = document.createElement('div'); row.className = 'lgrow';
          var sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = it.color;
          var nm = document.createElement('span'); nm.className = 'lgname';
          nm.textContent = it.label + (it.count > 0 ? ' · ' + it.count + ' 个' + (it.servers && it.servers.length ? ' ' + it.servers.join(', ') : '') : '');
          var tk = document.createElement('span'); tk.className = 'lgtok'; tk.textContent = '≈' + fmtTok(it.tokens);
          var pc = document.createElement('span'); pc.className = 'lgtok'; pc.textContent = it.pct + '%';
          row.appendChild(sw); row.appendChild(nm); row.appendChild(tk); row.appendChild(pc);
          lg.appendChild(row);
        });
        us.appendChild(lg);
      }
      var ms = document.createElement('div'); ms.className = 'small'; ms.textContent = ud.messages + ' 条消息'; us.appendChild(ms);
      if (ud.estimated) {
        var est = document.createElement('div'); est.className = 'small'; est.textContent = '* 无官方定价，按 $' + ud.fallbackPerM + '/1M 估算'; us.appendChild(est);
      }
    } else {
      var e3 = document.createElement('div'); e3.className = 'empty'; e3.textContent = '还没有数据（发一条消息后更新）'; us.appendChild(e3);
    }
    updateAllLabel();
    renderTabs();
  }

  byId('tabs').addEventListener('click', function (ev) {
    var t = ev.target && ev.target.getAttribute ? ev.target.getAttribute('data-tab') : null;
    if (!t) return;
    draft.tab = t;
    renderTabs();
  });
  byId('decimals').addEventListener('input', function (ev) { draft.decimals = Number(ev.target.value); });
  byId('costDecimals').addEventListener('input', function (ev) { draft.costDecimals = Number(ev.target.value); });

  byId('allProviders').addEventListener('click', function () {
    if (!state) return;
    var target = !allOf(state.providers || [], draft.providers);
    (state.providers || []).forEach(function (it) { draft.providers[it.name] = target; });
    render();
  });
  byId('cancel').addEventListener('click', function () { post({ type: 'close' }); });
  byId('done').addEventListener('click', function () {
    if (!state) return;
    var ps = (state.providers || []).filter(function (it) { return !!draft.providers[it.name]; }).map(function (it) { return it.name; });
    var pw = {};
    (state.providers || []).forEach(function (it) {
      var wins = it.windows || [];
      if (!wins.length) return;
      var map = draft.providerWindows[it.name] || {};
      var sel = wins.filter(function (w) { return !!map[w.name]; }).map(function (w) { return w.name; });
      if (sel.length && sel.length < wins.length) pw[it.name] = sel;
    });
    post({
      type: 'save', providers: ps, providerWindows: pw, layout: draft.layout, autoApprove: draft.autoApprove,
      notificationSound: !!draft.notificationSound, soundEffects: !!draft.soundEffects,
      showTps: !!draft.showTps, showUsage: !!draft.showUsage, showQuota: !!draft.showQuota, showPermission: !!draft.showPermission,
      barProviders: (state.providers || []).filter(function (it) { return !!draft.barProviders[it.name]; }).map(function (it) { return it.name; }),
      decimals: Number(draft.decimals), costDecimals: Number(draft.costDecimals)
    });
  });
  byId('refresh').addEventListener('click', function () { post({ type: 'refresh' }); });

  function tabForFocus(f) {
    if (f === 'provider' || f === 'window' || f === 'quota') return 'quota';
    if (f === 'permission' || f === 'usage') return f;
    return null;
  }

  alma.onMessage(function (msg) {
    if (!msg || msg.type !== 'state') return;
    state = msg;
    draft.providers = {};
    draft.providerWindows = {};
    var selP = msg.selectedProviders || [];
    (msg.providers || []).forEach(function (it) { draft.providers[it.name] = selP.indexOf(it.name) >= 0; });
    var pwm = msg.providerWindows || {};
    (msg.providers || []).forEach(function (it) {
      var wins = it.windows || [];
      if (!wins.length) return;
      var sel = pwm[it.name];
      draft.providerWindows[it.name] = {};
      wins.forEach(function (w) {
        draft.providerWindows[it.name][w.name] = !sel || sel.indexOf(w.name) >= 0;
      });
    });
    draft.layout = msg.layout || 'v1';
    draft.autoApprove = msg.autoApprove;
    draft.notificationSound = msg.notificationSound !== false;
    draft.soundEffects = msg.soundEffects !== false;
    draft.showTps = msg.showTps !== false;
    draft.showUsage = msg.showUsage !== false;
    draft.showQuota = msg.showQuota !== false;
    draft.showPermission = msg.showPermission !== false;
    draft.barProviders = {};
    var selB = msg.barProviders || [];
    (msg.providers || []).forEach(function (it) { draft.barProviders[it.name] = selB.indexOf(it.name) >= 0; });
    draft.decimals = typeof msg.decimals === 'number' ? msg.decimals : 1;
    draft.costDecimals = typeof msg.costDecimals === 'number' ? msg.costDecimals : 4;
    var ft = tabForFocus(msg.focus);
    if (ft) draft.tab = ft;
    render();
    if (msg.focus && msg.focus !== 'quota' && msg.focus !== 'permission' && msg.focus !== 'usage') {
      var fe = byId('sec-' + msg.focus);
      if (fe && fe.scrollIntoView) fe.scrollIntoView({ block: 'start' });
    }
  });
  post({ type: 'ready' });
})();
</script>
</body>
</html>`;
