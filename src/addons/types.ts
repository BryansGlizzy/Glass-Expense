import type React from 'react';
import type { JobView } from '../e2ee/store';
import type { IntakeVehicle, JobIntake } from '../invoice/intake';
import type { CustomerJobHistoryItem, CustomerRecord, CustomerSubject, CustomerView, SubjectKind } from '../crm/types';
import type { OrgView, OrgMemberView, OrgAssignmentView } from '../e2ee/orgs';

export interface AddonPwaConfig {
  themeColor?: string;
  backgroundColor?: string;
  description?: string;
  icons?: Array<string | { src: string; sizes?: string; type?: string; purpose?: string }>;
}

export interface AddonProxyRuleSummary {
  baseUrl?: string;
  baseUrlEnv?: string;
  fallbackUrl?: string;
  methods?: Array<'GET' | 'POST'>;
  cacheTtlSec?: number;
  allowCustomBaseUrl?: boolean;
}

export interface AddonSummary {
  id: string;
  name: string;
  shortName: string;
  version: string;
  description: string | null;
  routePrefix: string;
  sandbox: 1 | 2;
  scope: 'global' | 'user';
  installToken?: string | null;
  pwa: AddonPwaConfig | null;
  permissions: string[];
  proxies?: Record<string, AddonProxyRuleSummary> | null;
  source: 'runtime' | 'repo' | 'local' | 'user';
  repository: string | null;
  enabled: boolean;
  clientEntryUrl: string;
  manifestUrl: string;
  hasServerApi: boolean;
  hasServerCode?: boolean;
  serverCodeBlocked?: boolean;
}

export interface AddonUpdateStatus {
  id: string;
  scope: 'global' | 'user';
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

export interface ManifestSecurityDiff {
  addedPermissions: string[];
  addedProxies: string[];
  addedServerCode: boolean;
  escalated: boolean;
}

export interface InspectedAddonArchive {
  manifest: {
    id: string;
    name: string;
    shortName: string;
    version: string;
    description?: string;
    repository?: string;
    sandbox: 1 | 2;
    permissions: string[];
    proxies?: Record<string, AddonProxyRuleSummary>;
    entry: { client: string; server?: string };
  };
  downloadUrl: string;
  sha256: string;
  inferredRepo: string | null;
  hasServerCode: boolean;
  securityDiff: ManifestSecurityDiff | null;
}

export interface AddonJobCardData {
  title: string;
  subtitle?: string;
  badges?: Array<{ label: string; value: string }>;
  actionLabel?: string;
  updatedAt?: string;
}

export interface AddonProxyEnv {
  osrmConfigured: boolean;
  photonConfigured: boolean;
  osrmUrl: string;
  photonUrl: string;
  region: string;
}

export interface JobAttachmentMeta {
  caption?: string;
  filename?: string;
  taken_at?: string;
  vehicleId?: string;
  vehicleLabel?: string;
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
  taxable?: boolean;
  vehicleId?: string;
}

export interface JobInvoicePaymentView {
  id: string;
  method: string;
  amount: number;
  date: string;
  reference: string;
  taxPortion: number;
  incomeEntryId?: string;
}

export interface JobInvoiceSummary {
  invoiceId: string | null;
  docType: 'estimate' | 'invoice' | null;
  status: string | null;
  invoiceNumber: string;
  grandTotal: number;
  paid: number;
  balance: number;
  fullyPaid: boolean;
  payments: JobInvoicePaymentView[];
  paymentMethods: Array<{ key: string; label: string; enabled: boolean }>;
}

export interface RecordJobPaymentInput {
  method: string;
  amount?: number;
  date?: string;
  reference?: string;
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
  host: { name: string; homeUrl: string; iconUrl: string; addonIconUrl?: string };
  jobs: {
    list: () => Promise<JobView[]>;
    get: (jobId: string) => Promise<JobView | null>;
    updateIntake: (jobId: string, patch: { vehicle?: Partial<NonNullable<JobIntake['vehicle']>>; vehicles?: IntakeVehicle[]; fields?: Record<string, string> }) => Promise<JobView | null>;
    appendEstimateItems: (jobId: string, items: EstimateLineInput[]) => Promise<{ invoiceId: string }>;
    getInvoiceSummary: (jobId: string) => Promise<JobInvoiceSummary>;
    recordPayment: (jobId: string, input: RecordJobPaymentInput) => Promise<JobInvoiceSummary>;
    setAddonCard: (jobId: string, card: AddonJobCardData | null) => Promise<void>;
  };
  attachments: {
    list: (jobId: string, opts?: { appOnly?: boolean }) => Promise<JobAttachmentView[]>;
    upload: (jobId: string, file: File | Blob, opts?: { category?: string; caption?: string; filename?: string; vehicleId?: string; vehicleLabel?: string; extra?: Record<string, any> }) => Promise<JobAttachmentView>;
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
  customers: {
    list: (opts?: { search?: string; includeArchived?: boolean }) => Promise<CustomerView[]>;
    get: (customerId: string) => Promise<CustomerView | null>;
    getForJob: (jobId: string) => Promise<{ customer: CustomerView; subjects: CustomerSubject[]; linkedSubjectIds: string[] } | null>;
    upsert: (input: Partial<CustomerRecord> & { id?: string }) => Promise<CustomerView>;
    listSubjects: (customerId: string, opts?: { kind?: SubjectKind; includeArchived?: boolean }) => Promise<CustomerSubject[]>;
    upsertSubject: (customerId: string, input: Partial<CustomerSubject> & { id?: string }) => Promise<CustomerSubject>;
    linkJob: (jobId: string, customerId: string | null, subjectIds?: string[]) => Promise<void>;
    listJobHistory: (customerId: string, opts?: { subjectId?: string }) => Promise<CustomerJobHistoryItem[]>;
  };
  ai: {
    getSettings: () => Promise<{ configured?: boolean; api_key?: string; base_url?: string; model?: string; use_on_device_ai?: boolean } | null>;
    vision: (input: { image: File | Blob; prompt: string; json?: boolean }) => Promise<{ content: string }>;
    ocrTextLocal: (file: File | Blob, opts?: { target?: 'vin' | 'plate' | 'odometer' | 'any'; scanBarcodes?: boolean }) => Promise<string>;
    ocrLocalDetailed?: (file: File | Blob, opts?: { target?: 'vin' | 'plate' | 'odometer' | 'any'; scanBarcodes?: boolean }) => Promise<{
      text: string;
      engine: 'barcode' | 'paddleocr' | 'tesseract';
      durationMs: number;
      barcodes: Array<{ format: string; text: string }>;
      barcodeError?: string;
      paddleError?: string;
      tesseractError?: string;
    }>;
    scanBarcodes?: (file: File | Blob) => Promise<Array<{ format: string; text: string }>>;
  };
  tax: {
    setContribution: (taxYear: number, data: TaxContribution) => Promise<void>;
  };
  location: {
    getCurrentPosition: (opts?: { enableHighAccuracy?: boolean; timeout?: number; maximumAge?: number }) => Promise<{ lat: number; lon: number; accuracy: number }>;
  };
  proxyFetch: <T = any>(
    proxyName: string,
    subpath?: string,
    init?: { method?: 'GET' | 'POST'; query?: Record<string, string | number | boolean | undefined>; body?: any; overrideBaseUrl?: string },
  ) => Promise<T>;
  getProxyEnv: () => Promise<AddonProxyEnv>;
  addonFetch: <T = any>(subpath: string, init?: { method?: string; body?: any }) => Promise<T>;
}

export interface AddonHookRegistrar {
  registerJobTab: (tab: Omit<JobTabRegistration, 'addonId'>) => void;
  registerTaxProvider: (provider: TaxDataProvider) => void;
}

export interface GeAddonModule {
  id?: string;
  register?: (sdk: GeAddonSdk, hooks: AddonHookRegistrar) => void | Promise<void>;
  mount?: (container: HTMLElement, props: { sdk: GeAddonSdk; addon: AddonSummary; subpath: string }) => void | (() => void);
  App?: React.ComponentType<{ sdk: GeAddonSdk; addon: AddonSummary; subpath: string }>;
}
