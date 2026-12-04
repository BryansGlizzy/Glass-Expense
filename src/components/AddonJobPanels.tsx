import React, { useEffect, useState } from 'react';
import { getRegisteredJobTabs, loadEnabledAddons } from '../addons/registry';
import { createAddonSdk } from '../addons/sdk';
import type { JobTabRegistration } from '../addons/types';
import type { JobView } from '../e2ee/store';

export default function AddonJobPanels({ job, onJobUpdated }: { job: JobView; onJobUpdated: () => void }) {
  const [tabs, setTabs] = useState<JobTabRegistration[]>([]);

  useEffect(() => {
    let active = true;
    loadEnabledAddons()
      .then(() => {
        if (!active) return;
        setTabs(getRegisteredJobTabs(job));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [job.id, job.updated_at]);

  if (tabs.length === 0) return null;

  return (
    <div className="space-y-4 mt-4">
      {tabs.map(tab => (
        <div key={`${tab.addonId}:${tab.id}`} className="rounded-2xl border border-white/10 bg-[#1c172d]/60 p-4 backdrop-blur-md">
          <div className="text-xs font-semibold uppercase tracking-wider text-[#7c3bed] mb-2">{tab.label}</div>
          {tab.render({ job, sdk: createAddonSdk(tab.addonId), onJobUpdated })}
        </div>
      ))}
    </div>
  );
}
