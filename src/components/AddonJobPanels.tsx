import React, { useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { fetchAddonList, getRegisteredJobTabs, loadEnabledAddons } from '../addons/registry';
import { createAddonSdk, loadDeclarativeJobCards } from '../addons/sdk';
import type { AddonJobCardData, AddonSummary, JobTabRegistration } from '../addons/types';
import type { JobView } from '../e2ee/store';

export default function AddonJobPanels({ job, onJobUpdated }: { job: JobView; onJobUpdated: () => void }) {
  const [tabs, setTabs] = useState<JobTabRegistration[]>([]);
  const [cards, setCards] = useState<Array<{ addonId: string; card: AddonJobCardData; routePrefix?: string }>>([]);
  const [addonsById, setAddonsById] = useState<Record<string, AddonSummary>>({});

  useEffect(() => {
    let active = true;
    Promise.all([
      loadDeclarativeJobCards(job.id).catch(() => []),
      fetchAddonList().catch(() => ({ addons: [] as AddonSummary[], canManage: false, canInstallPersonal: false, allowServerCode: false })),
      loadEnabledAddons().catch(() => []),
    ]).then(([declCards, addonRes]) => {
      if (!active) return;
      const map: Record<string, AddonSummary> = {};
      for (const a of addonRes.addons) map[a.id] = a;
      setAddonsById(map);
      setCards(declCards.map(c => ({ ...c, routePrefix: map[c.addonId]?.routePrefix })));
      const declIds = new Set(declCards.map(c => c.addonId));
      // Only show legacy v1 React tabs if that addon hasn't published a declarative card
      setTabs(getRegisteredJobTabs(job).filter(t => !declIds.has(t.addonId)));
    });
    return () => { active = false; };
  }, [job.id, job.updated_at]);

  if (cards.length === 0 && tabs.length === 0) return null;

  return (
    <div className="space-y-4 mt-4">
      {/* Declarative sandboxed addon cards (zero untrusted JS executed on Job page) */}
      {cards.map(({ addonId, card, routePrefix }) => (
        <div key={`card:${addonId}`} className="rounded-2xl border border-white/10 bg-[#1c172d]/60 p-4 backdrop-blur-md space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-[#7c3bed]">{card.title}</div>
              {card.subtitle && <div className="text-sm text-gray-200 mt-0.5">{card.subtitle}</div>}
            </div>
            {routePrefix && (
              <a
                href={routePrefix}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#7c3bed]/15 hover:bg-[#7c3bed]/25 text-xs font-medium text-[#a78bfa] border border-[#7c3bed]/30 transition-colors"
              >
                <span>{card.actionLabel || 'Open App'}</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
          {card.badges && card.badges.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {card.badges.map((b, i) => (
                <span key={i} className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-black/30 border border-white/10 text-xs text-gray-200">
                  <span className="text-gray-400">{b.label}:</span>
                  <span className="font-mono font-semibold">{b.value}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      ))}

      {/* Legacy v1 admin-installed addon tabs */}
      {tabs.map(tab => (
        <div key={`${tab.addonId}:${tab.id}`} className="rounded-2xl border border-white/10 bg-[#1c172d]/60 p-4 backdrop-blur-md">
          <div className="text-xs font-semibold uppercase tracking-wider text-[#7c3bed] mb-2">{tab.label}</div>
          {tab.render({
            job,
            sdk: createAddonSdk(tab.addonId, { permissions: addonsById[tab.addonId]?.permissions, sandbox: 1 }),
            onJobUpdated,
          })}
        </div>
      ))}
    </div>
  );
}
