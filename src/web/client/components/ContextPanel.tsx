import React, { useState, useEffect } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface Props {
  repo: string;
}

type Tier = 'micro' | 'standard' | 'full';

const TIERS: { id: Tier; label: string; desc: string }[] = [
  { id: 'micro', label: 'Micro', desc: '~200 tokens' },
  { id: 'standard', label: 'Standard', desc: '~1500 tokens' },
  { id: 'full', label: 'Full', desc: '~8000 tokens' },
];

function formatAge(secs: number): string {
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  return `${Math.floor(secs / 3600)}h ago`;
}

// Minimal markdown → HTML — bold, inline code, headers, lists, paragraphs
function renderMarkdown(md: string): string {
  return md
    .replace(
      /^### (.+)$/gm,
      '<h3 class="mt-4 mb-1 text-sm font-semibold text-foreground/90">$1</h3>'
    )
    .replace(
      /^## (.+)$/gm,
      '<h2 class="mt-5 mb-1.5 text-base font-semibold text-foreground">$1</h2>'
    )
    .replace(
      /^# (.+)$/gm,
      '<h1 class="mt-2 mb-2 text-lg font-bold text-foreground">$1</h1>'
    )
    .replace(
      /\*\*(.+?)\*\*/g,
      '<strong class="font-semibold text-foreground/90">$1</strong>'
    )
    .replace(
      /`([^`]+)`/g,
      '<code class="rounded bg-muted px-1 py-0.5 font-mono text-xs text-cyan-400">$1</code>'
    )
    .replace(
      /^[-*] (.+)$/gm,
      '<li class="ml-4 list-disc text-sm text-muted-foreground">$1</li>'
    )
    .replace(
      /^\d+\. (.+)$/gm,
      '<li class="ml-4 list-decimal text-sm text-muted-foreground">$1</li>'
    )
    .replace(/\n\n/g, '</p><p class="my-2 text-sm text-muted-foreground">')
    .replace(/\n/g, '<br/>');
}

export function ContextPanel({ repo }: Props) {
  const [tier, setTier] = useState<Tier>('standard');
  const [content, setContent] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [ageSeconds, setAgeSeconds] = useState<number | null>(null);

  useEffect(() => {
    setLoading(true);
    fetch(`/api/context?repo=${encodeURIComponent(repo)}&tier=${tier}`)
      .then((r) => r.json())
      .then((data: { content: string; data_age_seconds: number }) => {
        setContent(data.content);
        setAgeSeconds(data.data_age_seconds);
      })
      .catch(() => setContent('Failed to load context.'))
      .finally(() => setLoading(false));
  }, [repo, tier]);

  return (
    <div className="space-y-3">
      {/* Tier selector */}
      <div className="flex items-center gap-1">
        {TIERS.map((t) => (
          <Button
            key={t.id}
            variant={tier === t.id ? 'secondary' : 'ghost'}
            size="sm"
            onClick={() => setTier(t.id)}
            className="h-8 gap-1.5"
          >
            {t.label}
            <span
              className={cn(
                'text-[10px]',
                tier === t.id ? 'text-muted-foreground' : 'text-muted-foreground/50'
              )}
            >
              {t.desc}
            </span>
          </Button>
        ))}
      </div>

      {/* Content card */}
      <Card className="min-h-48 gap-0 rounded-lg py-0">
        <CardContent className="px-4 py-4">
          {loading ? (
            <div className="flex items-center gap-2 text-muted-foreground">
              <svg
                className="size-4 animate-spin"
                fill="none"
                viewBox="0 0 24 24"
              >
                <circle
                  className="opacity-25"
                  cx="12"
                  cy="12"
                  r="10"
                  stroke="currentColor"
                  strokeWidth="4"
                />
                <path
                  className="opacity-75"
                  fill="currentColor"
                  d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                />
              </svg>
              <span className="text-sm">Loading context…</span>
            </div>
          ) : (
            <>
              <div
                className="leading-relaxed"
                dangerouslySetInnerHTML={{ __html: renderMarkdown(content) }}
              />
              {ageSeconds !== null && ageSeconds > 300 && (
                <p className="mt-4 border-t border-border pt-3 text-xs text-muted-foreground/60">
                  Context generated {formatAge(ageSeconds)} — may not reflect
                  latest pushes
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
