import React, { Suspense, useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Zap,
  RefreshCw,
  Users,
  ShieldAlert,
  Flame,
  ScrollText,
  Sparkles,
  Globe,
  Code2,
  Settings,
  GitBranch,
  Terminal,
  Activity,
} from 'lucide-react';

const AtlasGraph = React.lazy(() => import('@/components/AtlasGraph'));
const CodeGraph = React.lazy(() => import('@/components/CodeGraph'));
import { TooltipProvider, Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/utils';
import { useLiveData } from '@/hooks/useLiveData';
import { PRList } from '@/components/PRList';
import { ConflictList } from '@/components/ConflictList';
import { ContextPanel } from '@/components/ContextPanel';
import { HotmapPanel } from '@/components/HotmapPanel';
import { DecisionsPanel } from '@/components/DecisionsPanel';
import { ActivityPanel } from '@/components/ActivityPanel';
import './style.css';

const REPO =
  (window as unknown as { __DEVSYNC_REPO__?: string }).__DEVSYNC_REPO__ ??
  new URLSearchParams(window.location.search).get('repo') ??
  'unknown/repo';

type View = 'team' | 'conflicts' | 'hotmap' | 'decisions' | 'context' | 'atlas' | 'code' | 'activity';

interface NavItem {
  id: View;
  icon: React.ElementType;
  label: string;
  group: number; // 0=team, 1=knowledge, 2=visual
}

const NAV_ITEMS: NavItem[] = [
  { id: 'team',      icon: Users,       label: 'Team',      group: 0 },
  { id: 'conflicts',  icon: ShieldAlert, label: 'Conflicts', group: 0 },
  { id: 'hotmap',     icon: Flame,       label: 'Hot Zones', group: 0 },
  { id: 'decisions',  icon: ScrollText,  label: 'Decisions', group: 1 },
  { id: 'context',    icon: Sparkles,    label: 'Context',   group: 1 },
  { id: 'activity',   icon: Activity,    label: 'Activity',  group: 2 },
  { id: 'atlas',      icon: Globe,       label: 'Atlas',     group: 2 },
  { id: 'code',       icon: Code2,       label: 'Code',      group: 2 },
];

function formatAge(d: Date): string {
  const secs = Math.floor((Date.now() - d.getTime()) / 1000);
  if (secs < 5) return 'just now';
  if (secs < 60) return `${secs}s ago`;
  return `${Math.floor(secs / 60)}m ago`;
}

function formatUptime(secs: number): string {
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
}

function GitHubPrompt() {
  return (
    <div className="flex flex-col items-center justify-center gap-4 py-20">
      <div className="flex size-14 items-center justify-center rounded-2xl bg-zinc-800/80 border border-zinc-700/50">
        <GitBranch className="size-7 text-zinc-400" />
      </div>
      <div className="text-center">
        <p className="text-sm font-medium text-zinc-300">Connect GitHub for team features</p>
        <p className="mt-1 text-xs text-zinc-500 max-w-sm">
          PR tracking, conflict detection, and team activity require a GitHub token.
          Code intelligence works without it.
        </p>
      </div>
      <div className="mt-2 flex items-center gap-2 rounded-lg bg-zinc-800/60 border border-zinc-700/40 px-4 py-2.5">
        <Terminal className="size-3.5 text-zinc-500" />
        <code className="text-xs text-cyan-400 font-mono">devsync init</code>
      </div>
    </div>
  );
}

function App() {
  const data = useLiveData(REPO);
  const hasToken = data.status?.has_github_token ?? true;
  const [active, setActive] = useState<View>(hasToken ? 'team' : 'code');

  // Switch to code tab when we learn there's no token
  useEffect(() => {
    if (data.status && !data.status.has_github_token && active === 'team' && data.prs.length === 0) {
      setActive('code');
    }
  }, [data.status?.has_github_token]);

  const conflictCount = data.conflicts.length;
  const criticalCount = data.conflicts.filter((c) => c.severity === 'critical').length;
  const activePRCount = data.prs.filter((p) => !p.is_stale).length;

  // Badge config per view
  const badges: Partial<Record<View, { count: number; color: string } | null>> = {
    team: activePRCount > 0 ? { count: activePRCount, color: 'bg-cyan-500' } : null,
    conflicts: conflictCount > 0
      ? { count: conflictCount, color: criticalCount > 0 ? 'bg-red-500' : 'bg-orange-500' }
      : null,
    decisions: data.decisions.length > 0 ? { count: data.decisions.length, color: 'bg-zinc-600' } : null,
  };

  const isFullscreen = active === 'atlas' || active === 'code';

  return (
    <TooltipProvider>
      <div className="flex h-screen bg-background text-foreground overflow-hidden">
        {/* ── Sidebar Icon Rail ── */}
        <nav className="flex w-14 flex-col items-center border-r border-border bg-zinc-950/80 py-3 flex-shrink-0">
          {/* Brand */}
          <div className="mb-4 flex size-8 items-center justify-center rounded-lg bg-cyan-500">
            <Zap className="size-4 text-black" />
          </div>

          {/* Nav Items */}
          <div className="flex flex-1 flex-col items-center gap-0.5">
            {NAV_ITEMS.map((item, i) => {
              const isActive = active === item.id;
              const badge = badges[item.id];
              const showSep = i > 0 && NAV_ITEMS[i - 1].group !== item.group;

              return (
                <React.Fragment key={item.id}>
                  {showSep && (
                    <div className="my-2 h-px w-6 bg-zinc-800" />
                  )}
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        onClick={() => setActive(item.id)}
                        className={cn(
                          'relative flex size-10 items-center justify-center rounded-lg transition-all duration-150',
                          isActive
                            ? 'bg-zinc-800/80 text-cyan-400'
                            : 'text-zinc-500 hover:text-zinc-300 hover:bg-zinc-800/40'
                        )}
                      >
                        {/* Active accent bar */}
                        {isActive && (
                          <div className="absolute left-0 top-1/2 -translate-y-1/2 h-5 w-[3px] rounded-r-full bg-cyan-400" />
                        )}
                        <item.icon className="size-[18px]" />
                        {/* Badge */}
                        {badge && (
                          <span
                            className={cn(
                              'absolute -top-0.5 -right-0.5 flex items-center justify-center rounded-full text-[9px] font-bold text-white',
                              badge.count > 9 ? 'h-4 min-w-4 px-0.5' : 'size-3.5',
                              badge.color
                            )}
                          >
                            {badge.count > 99 ? '99+' : badge.count}
                          </span>
                        )}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="right" sideOffset={8}>
                      {item.label}
                    </TooltipContent>
                  </Tooltip>
                </React.Fragment>
              );
            })}
          </div>

          {/* Bottom: status */}
          <div className="mt-auto flex flex-col items-center gap-2">
            {/* Sync indicator */}
            <div className="flex flex-col items-center gap-1">
              <div
                className={cn(
                  'size-2 rounded-full',
                  data.connected ? 'bg-emerald-500' : 'bg-zinc-600'
                )}
              />
              <span className="text-[9px] text-zinc-600">
                {data.connected ? 'live' : 'off'}
              </span>
            </div>
          </div>
        </nav>

        {/* ── Main Area ── */}
        <div className="flex flex-1 flex-col min-w-0">
          {/* Header — only show for non-fullscreen views */}
          {!isFullscreen && (
            <header className="flex h-12 items-center justify-between border-b border-border px-5 flex-shrink-0">
              <div className="flex items-center gap-3">
                <h1 className="text-sm font-medium text-zinc-200">
                  {NAV_ITEMS.find((n) => n.id === active)?.label}
                </h1>
                <span className="text-zinc-700">/</span>
                <span className="font-mono text-xs text-zinc-500">{REPO}</span>
              </div>
              <div className="flex items-center gap-3 text-xs">
                {data.loading && (
                  <span className="flex items-center gap-1.5 text-zinc-500">
                    <RefreshCw className="size-3 animate-spin" />
                    syncing
                  </span>
                )}
                {data.lastUpdated && !data.loading && (
                  <span className="text-zinc-600">{formatAge(data.lastUpdated)}</span>
                )}
                {data.status && (
                  <span className="text-zinc-700">
                    up {formatUptime(data.status.uptime_seconds)}
                  </span>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 text-zinc-500 hover:text-zinc-300"
                  onClick={data.refresh}
                >
                  <RefreshCw className="size-3.5" />
                </Button>
              </div>
            </header>
          )}

          {/* Content */}
          <div className="flex-1 overflow-hidden">
            {/* ── List Views ── */}
            {active === 'team' && (
              <ScrollArea className="h-full">
                <div className="mx-auto max-w-6xl px-6 py-5">
                  {!hasToken && data.prs.length === 0 ? (
                    <GitHubPrompt />
                  ) : (
                    <>
                      <div className="mb-4">
                        <p className="text-xs text-zinc-500">
                          {activePRCount} active PR{activePRCount !== 1 ? 's' : ''}
                          {data.prs.filter((p) => p.is_stale).length > 0 &&
                            ` + ${data.prs.filter((p) => p.is_stale).length} stale`}
                        </p>
                      </div>
                      <PRList
                        prs={data.prs}
                        conflicts={data.conflicts}
                        activity={data.activity}
                        onOpenConflicts={() => setActive('conflicts')}
                      />
                    </>
                  )}
                </div>
              </ScrollArea>
            )}

            {active === 'conflicts' && (
              <ScrollArea className="h-full">
                <div className="mx-auto max-w-6xl px-6 py-5">
                  {!hasToken && data.conflicts.length === 0 ? (
                    <GitHubPrompt />
                  ) : (
                    <>
                      <div className="mb-4">
                        <p className="text-xs text-zinc-500">
                          {conflictCount === 0
                            ? 'No conflicts detected'
                            : `${conflictCount} conflict${conflictCount !== 1 ? 's' : ''} detected`}
                        </p>
                      </div>
                      <ConflictList conflicts={data.conflicts} />
                    </>
                  )}
                </div>
              </ScrollArea>
            )}

            {active === 'hotmap' && (
              <ScrollArea className="h-full">
                <div className="mx-auto max-w-6xl px-6 py-5">
                  {!hasToken && data.hotmap.length === 0 ? (
                    <GitHubPrompt />
                  ) : (
                    <>
                      <div className="mb-4">
                        <p className="text-xs text-zinc-500">Directory activity heatmap</p>
                      </div>
                      <HotmapPanel hotmap={data.hotmap} />
                    </>
                  )}
                </div>
              </ScrollArea>
            )}

            {active === 'decisions' && (
              <ScrollArea className="h-full">
                <div className="mx-auto max-w-6xl px-6 py-5">
                  {!hasToken && data.decisions.length === 0 ? (
                    <GitHubPrompt />
                  ) : (
                    <>
                      <div className="mb-4">
                        <p className="text-xs text-zinc-500">
                          {data.decisions.length === 0
                            ? 'No decisions'
                            : `${data.decisions.length} decision${data.decisions.length !== 1 ? 's' : ''} from PR bodies`}
                        </p>
                      </div>
                      <DecisionsPanel
                        decisions={data.decisions}
                        onDecisionAction={data.updateDecisionStatus}
                      />
                    </>
                  )}
                </div>
              </ScrollArea>
            )}

            {active === 'context' && (
              <ScrollArea className="h-full">
                <div className="mx-auto max-w-3xl px-6 py-5">
                  {!hasToken ? (
                    <GitHubPrompt />
                  ) : (
                    <>
                      <div className="mb-4">
                        <p className="text-xs text-zinc-500">AI context summary</p>
                      </div>
                      <ContextPanel repo={REPO} />
                    </>
                  )}
                </div>
              </ScrollArea>
            )}

            {active === 'activity' && (
              <ScrollArea className="h-full">
                <div className="mx-auto max-w-3xl px-6 py-5">
                  <ActivityPanel repo={REPO} />
                </div>
              </ScrollArea>
            )}

            {/* ── Fullscreen Graph Views ── */}
            {active === 'atlas' && (
              <div className="h-full bg-[#0a0a0a]">
                <Suspense
                  fallback={
                    <div className="flex h-full items-center justify-center">
                      <div className="flex flex-col items-center gap-3">
                        <div className="size-6 animate-spin rounded-full border-2 border-cyan-500 border-t-transparent" />
                        <span className="font-mono text-xs text-zinc-500">loading atlas</span>
                      </div>
                    </div>
                  }
                >
                  <AtlasGraph repo={REPO} />
                </Suspense>
              </div>
            )}

            {active === 'code' && (
              <div className="h-full bg-[#0a0a0a]">
                <Suspense
                  fallback={
                    <div className="flex h-full items-center justify-center">
                      <div className="flex flex-col items-center gap-3">
                        <div className="size-6 animate-spin rounded-full border-2 border-violet-500 border-t-transparent" />
                        <span className="font-mono text-xs text-zinc-500">loading code graph</span>
                      </div>
                    </div>
                  }
                >
                  <CodeGraph repo={REPO} />
                </Suspense>
              </div>
            )}
          </div>

          {/* Footer status bar */}
          {data.status && !isFullscreen && (
            <footer className="flex h-7 items-center gap-3 border-t border-border px-5 text-[10px] text-zinc-600 flex-shrink-0">
              <span>v{data.status.version}</span>
              <span className="text-zinc-800">|</span>
              <span className={data.status.sync_complete ? 'text-emerald-700' : 'text-yellow-700'}>
                {data.status.sync_complete ? 'synced' : 'syncing'}
              </span>
              {data.status.poll_interval_seconds && (
                <>
                  <span className="text-zinc-800">|</span>
                  <span>poll {data.status.poll_interval_seconds}s</span>
                </>
              )}
              {(data.status.consecutive_failures ?? 0) > 0 && (
                <>
                  <span className="text-zinc-800">|</span>
                  <span className="text-yellow-600">{data.status.consecutive_failures} failures</span>
                </>
              )}
              {data.status.rate_limit && (
                <>
                  <span className="text-zinc-800">|</span>
                  <span>API: {data.status.rate_limit.remaining} left</span>
                </>
              )}
            </footer>
          )}
        </div>
      </div>
    </TooltipProvider>
  );
}

const root = createRoot(document.getElementById('root')!);
root.render(<App />);
