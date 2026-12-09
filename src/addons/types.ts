import type React from 'react';
import type { JobView } from '../e2ee/store';
import type { JobIntake } from '../invoice/intake';
import type { OrgView, OrgMemberView, OrgAssignmentView } from '../e2ee/orgs';

export interface AddonSummary {
  id: string;
  name: string;
  shortName: string;
  version: string;
  description: string | null;
  routePrefix: string;
  pwa: {
    themeColor?: string;
    backgroundColor?: string;
    description?: string;
    icons?: Array<string | { src: string; sizes?: string; type?: string; purpose?: string }>;
  } | null;
  permissions: string[];
  source: 'runtime' | 'repo' | 'local';
  repository?: string | null;
  enabled: boolean;
  clientEntryUrl: string;
  manifestUrl: string;
  hasServerApi: boolean;
}

export interface AddonUpdateStatus {
  id: string;
  repository: string | null;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  canAutoUpdate: boolean;
  releaseUrl: string | null;
  downloadUrl: string | null;
  sha256: string | null;
  publishedAt: string | null;
  error?: string;
}

export interface JobAttachmentMeta {
  caption?: string;
  filename?: string;
  taken_at?: string;
  extra?: Record<string, any>;
}

export interface JobAttachmentView {
  id: string;
  job_id: string;
  user_id: string;
  user_name: string;
  app_id: string;
  category: string;
  file_url: string;
  mime: string;
  meta: JobAttachmentMeta;
  created_at: string;
}

export type AppRecordScope = 'job' | 'org' | 'user';

export interface AppRecordView<T = any> {
  id: string;
  app_id: string;
  record_type: string;
  scope_type: AppRecordScope;
  scope_id: string;
  user_id: string;
  data: T;
  created_at: string;
  updated_at: string;
}

export interface EstimateLineInput {
  description: string;
  quantity: number;
  unitPrice: number;
  kind?: 'labor' | 'materials' | 'fee' | 'custom';
}

export interface JobTabRegistration {
  addonId: string;
  id: string;
  label: string;
  match?: (job: JobView) => boolean;
  render: (props: { job: JobView; sdk: GeAddonSdk; onJobUpdated: () => void }) => React.ReactNode;
}

export interface TaxContribution {
  businessMiles?: number;
  vehicles?: Array<{
    id: string;
    name: string;
    businessMiles: number;
    businessUsePct: number;
    linkedJobId?: string | null;
  }>;
}

export type TaxDataProvider = (taxYear: number, sdk: GeAddonSdk) => Promise<TaxContribution | null>;

export interface GeAddonSdk {
  addonId: string;
  user: { id: string; username: string };
  host: { name: string; homeUrl: string; iconUrl: string };
  jobs: {
    list: () => Promise<JobView[]>;
    get: (jobId: string) => Promise<JobView | null>;
    updateIntake: (jobId: string, patch: { vehicle?: Partial<NonNullable<JobIntake['vehicle']>>; fields?: Record<string, string> }) => Promise<JobView | null>;
    appendEstimateItems: (jobId: string, items: EstimateLineInput[]) => Promise<{ invoiceId: string }>;
  };
  attachments: {
    list: (jobId: string, opts?: { appOnly?: boolean }) => Promise<JobAttachmentView[]>;
    upload: (jobId: string, file: File | Blob, opts?: { category?: string; caption?: string; filename?: string; extra?: Record<string, any> }) => Promise<JobAttachmentView>;
    downloadBlobUrl: (jobId: string, attachment: JobAttachmentView) => Promise<string>;
    remove: (jobId: string, attachmentId: string) => Promise<void>;
  };
  records: {
    list: <T = any>(scopeType: AppRecordScope, scopeId: string, recordType?: string) => Promise<AppRecordView<T>[]>;
    put: <T = any>(params: { id?: string; scopeType: AppRecordScope; scopeId: string; recordType: string; data: T }) => Promise<AppRecordView<T>>;
    remove: (id: string) => Promise<void>;
  };
  expenses: {
    create: (jobId: string, input: {
      amount: number;
      description: string;
      entry_type?: 'expense' | 'income';
      date?: string;
      tagIds?: string[];
      receiptFile?: File | Blob | null;
    }) => Promise<any>;
  };
  orgs: {
    list: () => Promise<OrgView[]>;
    listMembers: (orgId: string) => Promise<OrgMemberView[]>;
    listAssignments: (orgId: string, jobId?: string) => Promise<OrgAssignmentView[]>;
  };
  ai: {
    getSettings: () => Promise<{ api_key?: string; base_url?: string; model?: string; use_on_device_ai?: boolean } | null>;
    ocrTextLocal: (file: File | Blob) => Promise<string>;
  };
  addonFetch: <T = any>(subpath: string, init?: { method?: string; body?: any }) => Promise<T>;
}

export interface AddonHookRegistrar {
  registerJobTab: (tab: Omit<JobTabRegistration, 'addonId'>) => void;
  registerTaxProvider: (provider: TaxDataProvider) => void;
}

export interface GeAddonModule {
  id?: string;
  register?: (sdk: GeAddonSdk, hooks: AddonHookRegistrar) => void | Promise<void>;
  App: React.ComponentType<{ sdk: GeAddonSdk; addon: AddonSummary; subpath: string }>;
}
