import { Campaign, SocialAsset } from '../types/campaign';
import { INITIAL_CAMPAIGNS, SEED_ASSETS } from '../data/initialCampaigns';
import { User, Company, Membership, ApprovalRequest, AuthSessionResponse, UserRole, CompanyProfile, CompanyUnderstoodSummary, InferredCompanyProfile } from '../types/auth';
import { StagedFileInspection, ImportUserChoice } from '../types/import';
import { DbKnowledgeSourceRow, DbCompanyKnowledgeRow, DbContactRow, DbAudienceListRow, DbCampaignContextSourceRow } from '../types/database';

async function companyAiRequest(url: string, init: RequestInit, ms: number, fallback: string) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) throw new Error(json?.message || json?.error || fallback);
    return json;
  } catch (error) {
    if (controller.signal.aborted) throw new Error(fallback);
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

const STORAGE_KEY_CAMPAIGNS = 'apex_autonoma_campaigns_v2';
const STORAGE_KEY_ASSETS = 'apex_autonoma_assets_v2';
const STORAGE_KEY_ACTIVE_CAMPAIGN = 'apex_autonoma_active_campaign_filter';
const STORAGE_KEY_SHEETS_URL = 'apex_autonoma_sheets_url';
const STORAGE_KEY_ACTIVE_COMPANY_CONTEXT = 'autonoma_active_company_id';
export const STORAGE_KEY_SESSION = 'autonoma_session_token';

function scopedStorageKey(baseKey: string): string {
  try {
    const companyId = localStorage.getItem(STORAGE_KEY_ACTIVE_COMPANY_CONTEXT);
    return companyId ? `${baseKey}:${companyId}` : `${baseKey}:unscoped`;
  } catch {
    return `${baseKey}:unscoped`;
  }
}

function hasActiveCompanyContext(): boolean {
  try {
    return Boolean(localStorage.getItem(STORAGE_KEY_ACTIVE_COMPANY_CONTEXT));
  } catch {
    return false;
  }
}

export function getAuthHeaders(additionalHeaders: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...additionalHeaders };
  try {
    const token = localStorage.getItem(STORAGE_KEY_SESSION);
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
  } catch {}
  return headers;
}

class AutonomaDataService {
  setActiveCompanyContext(companyId?: string | null): void {
    try {
      if (companyId) {
        localStorage.setItem(STORAGE_KEY_ACTIVE_COMPANY_CONTEXT, companyId);
      } else {
        localStorage.removeItem(STORAGE_KEY_ACTIVE_COMPANY_CONTEXT);
      }
    } catch {}
  }

  getSessionToken(): string | null {
    try {
      return localStorage.getItem(STORAGE_KEY_SESSION);
    } catch {
      return null;
    }
  }

  setSessionToken(token: string | null): void {
    try {
      if (token) {
        localStorage.setItem(STORAGE_KEY_SESSION, token);
      } else {
        localStorage.removeItem(STORAGE_KEY_SESSION);
      }
    } catch {}
  }

  public getAuthHeaders(additionalHeaders: Record<string, string> = {}): Record<string, string> {
    return getAuthHeaders(additionalHeaders);
  }

  private async fetchWithAuth(url: string, options: RequestInit = {}): Promise<Response> {
    const headers = this.getAuthHeaders((options.headers as Record<string, string>) || {});
    return fetch(url, { ...options, headers });
  }

  /**
   * Loads all campaigns from server-side durable database,
   * with fallback to localStorage.
   */
  async loadCampaigns(): Promise<Campaign[]> {
    try {
      const res = await this.fetchWithAuth('/api/autonoma/campaigns');
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.data)) {
          const serverCampaigns: Campaign[] = json.data;
          try {
            localStorage.setItem(scopedStorageKey(STORAGE_KEY_CAMPAIGNS), JSON.stringify(serverCampaigns));
          } catch {}
          return serverCampaigns;
        }
      } else if (res.status === 401 || res.status === 403) {
        // Access forbidden or session expired: never return unpermitted campaigns
        return [];
      }
    } catch (err) {
      console.warn('[AutonomaDataService] Network fetch failed, falling back to local cache:', err);
    }

    // Fallback to localStorage cache
    try {
      const local = localStorage.getItem(scopedStorageKey(STORAGE_KEY_CAMPAIGNS));
      if (local) {
        const parsed = JSON.parse(local);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {}

    return hasActiveCompanyContext() ? [] : INITIAL_CAMPAIGNS;
  }

  /**
   * Loads a single campaign by ID
   */
  async loadCampaign(id: string): Promise<Campaign | null> {
    try {
      const res = await this.fetchWithAuth(`/api/autonoma/campaigns/${encodeURIComponent(id)}`);
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.data) return json.data;
      }
    } catch (err) {
      console.warn(`[AutonomaDataService] Failed to load campaign ${id}:`, err);
    }

    const all = await this.loadCampaigns();
    return all.find(c => c.id === id) || null;
  }

  /**
   * Persists a campaign to server-side durable database and Google Sheets
   */
  async saveCampaign(campaign: Campaign): Promise<Campaign> {
    try {
      const res = await this.fetchWithAuth('/api/autonoma/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(campaign)
      });

      const json = await res.json().catch(() => null);

      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(
          json?.error ||
          `Campaign persistence failed with HTTP ${res.status}`
        );
      }

      this.updateLocalCampaignCache(json.data);
      return json.data;
    } catch (err: any) {
      console.error('[AutonomaDataService] AUTHORITATIVE campaign save failed:', err);
      throw new Error(
        err?.message ||
        'Campaign could not be saved to the operational database.'
      );
    }
  }

  /**
   * Atomically commits a campaign and all its assets to the authoritative server database
   * and Google Sheets write-through. Throws on any failure.
   */
  async commitCampaign(campaign: Campaign, assets: SocialAsset[]): Promise<{
    campaign: Campaign;
    assets: SocialAsset[];
    assetCount: number;
    persistence: { server: boolean; googleSheets: boolean };
  }> {
    if (!campaign) {
      throw new Error('Campaign object is required.');
    }
    if (!Array.isArray(assets)) {
      throw new Error('Assets array is required.');
    }

    try {
      const res = await this.fetchWithAuth('/api/autonoma/campaigns/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ campaign, assets })
      });

      const json = await res.json().catch(() => null);

      if (!res.ok || !json?.success) {
        throw new Error(
          json?.error ||
          `Atomic campaign commit failed with HTTP ${res.status}`
        );
      }

      const confirmedCampaign: Campaign = json.campaign || campaign;
      const confirmedAssets: SocialAsset[] = assets;

      this.updateLocalCampaignCache(confirmedCampaign);
      this.prependLocalAssetsCache(confirmedAssets);

      return {
        campaign: confirmedCampaign,
        assets: confirmedAssets,
        assetCount: json.assetCount ?? confirmedAssets.length,
        persistence: json.persistence || { server: true, googleSheets: true }
      };
    } catch (err: any) {
      console.error('[AutonomaDataService] Commit failed:', err);
      throw new Error(
        err?.message || 'Campaign commit to authoritative database failed.'
      );
    }
  }

  /**
   * Updates an existing campaign
   */
  async updateCampaign(
    campaignId: string,
    updates: Partial<Campaign>
  ): Promise<Campaign> {
    try {
      const res = await this.fetchWithAuth(
        `/api/autonoma/campaigns/${encodeURIComponent(campaignId)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updates)
        }
      );

      const json = await res.json().catch(() => null);

      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(
          json?.error ||
          `Campaign update failed with HTTP ${res.status}`
        );
      }

      this.updateLocalCampaignCache(json.data);
      return json.data;
    } catch (err: any) {
      console.error(
        `[AutonomaDataService] AUTHORITATIVE update failed for ${campaignId}:`,
        err
      );
      throw new Error(
        err?.message ||
        `Campaign ${campaignId} could not be updated in the operational database.`
      );
    }
  }

  /**
   * Archives a campaign in the operational database
   */
  async archiveCampaign(campaignId: string): Promise<Campaign> {
    try {
      const res = await this.fetchWithAuth(`/api/autonoma/campaigns/${encodeURIComponent(campaignId)}/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(json?.error || `Failed to archive campaign ${campaignId}`);
      }
      this.updateLocalCampaignCache(json.data);
      return json.data;
    } catch (err: any) {
      console.error(`[AutonomaDataService] Archive campaign failed for ${campaignId}:`, err);
      throw new Error(err?.message || `Could not archive campaign ${campaignId}`);
    }
  }

  /**
   * Restores an archived campaign
   */
  async restoreCampaign(campaignId: string): Promise<Campaign> {
    try {
      const res = await this.fetchWithAuth(`/api/autonoma/campaigns/${encodeURIComponent(campaignId)}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(json?.error || `Failed to restore campaign ${campaignId}`);
      }
      this.updateLocalCampaignCache(json.data);
      return json.data;
    } catch (err: any) {
      console.error(`[AutonomaDataService] Restore campaign failed for ${campaignId}:`, err);
      throw new Error(err?.message || `Could not restore campaign ${campaignId}`);
    }
  }

  /**
   * Permanently deletes a campaign and its associated assets
   */
  async deleteCampaignPermanently(campaignId: string): Promise<{
    success: boolean;
    deletedCampaignId: string;
    deletedAssetCount: number;
  }> {
    try {
      const res = await this.fetchWithAuth(`/api/autonoma/campaigns/${encodeURIComponent(campaignId)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' }
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `Failed to permanently delete campaign ${campaignId}`);
      }
      this.removeCampaignFromLocalCache(campaignId);
      return json;
    } catch (err: any) {
      console.error(`[AutonomaDataService] Permanent delete failed for campaign ${campaignId}:`, err);
      throw new Error(err?.message || `Could not permanently delete campaign ${campaignId}`);
    }
  }

  /**
   * Loads all assets, optionally filtered by campaignId
   */
  async loadAssets(campaignId?: string): Promise<SocialAsset[]> {
    try {
      const query = campaignId && campaignId !== 'all' ? `?campaignId=${encodeURIComponent(campaignId)}` : '';
      const res = await this.fetchWithAuth(`/api/autonoma/assets${query}`);
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.data)) {
          const serverAssets: SocialAsset[] = json.data;
          try {
            if (!campaignId || campaignId === 'all') {
              localStorage.setItem(scopedStorageKey(STORAGE_KEY_ASSETS), JSON.stringify(serverAssets));
            }
          } catch {}
          if (campaignId && campaignId !== 'all') {
            return serverAssets.filter(a => a.campaignId === campaignId);
          }
          return serverAssets;
        }
      } else if (res.status === 401 || res.status === 403) {
        return [];
      }
    } catch (err) {
      console.warn('[AutonomaDataService] Network assets fetch failed, falling back to local cache:', err);
    }

    // Fallback to local storage
    try {
      const local = localStorage.getItem(scopedStorageKey(STORAGE_KEY_ASSETS));
      if (local) {
        const parsed: SocialAsset[] = JSON.parse(local);
        if (Array.isArray(parsed) && parsed.length > 0) {
          if (campaignId && campaignId !== 'all') {
            return parsed.filter(a => a.campaignId === campaignId);
          }
          return parsed;
        }
      }
    } catch {}

    if (campaignId && campaignId !== 'all') {
      return SEED_ASSETS.filter(a => a.campaignId === campaignId);
    }
    return hasActiveCompanyContext() ? [] : SEED_ASSETS;
  }

  /**
   * Loads assets for a specific campaign
   */
  async loadAssetsByCampaign(campaignId: string): Promise<SocialAsset[]> {
    return this.loadAssets(campaignId);
  }

  /**
   * Persists a batch of assets (used by Campaign Director after synthesis)
   */
  async saveAssetsBatch(assets: SocialAsset[]): Promise<{ count: number }> {
    if (!Array.isArray(assets) || assets.length === 0) {
      return { count: 0 };
    }

    try {
      const res = await this.fetchWithAuth('/api/autonoma/assets/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assets })
      });

      const json = await res.json().catch(() => null);

      if (!res.ok || !json?.success) {
        throw new Error(
          json?.error ||
          `Asset batch persistence failed with HTTP ${res.status}`
        );
      }

      const persistedCount = Number(json.count ?? 0);

      if (persistedCount !== assets.length) {
        throw new Error(
          `Database persisted ${persistedCount} of ${assets.length} assets.`
        );
      }

      this.prependLocalAssetsCache(assets);
      return { count: persistedCount };
    } catch (err: any) {
      console.error('[AutonomaDataService] AUTHORITATIVE asset batch save failed:', err);
      throw new Error(
        err?.message ||
        'Campaign assets could not be saved to the operational database.'
      );
    }
  }

  /**
   * Updates a single asset (e.g. status changes, generated media)
   */
  async updateAsset(asset: SocialAsset): Promise<SocialAsset> {
    try {
      const res = await this.fetchWithAuth(
        `/api/autonoma/assets/${encodeURIComponent(asset.id)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(asset)
        }
      );

      const json = await res.json().catch(() => null);

      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(
          json?.error ||
          `Asset update failed with HTTP ${res.status}`
        );
      }

      this.updateLocalAssetCache(json.data);
      return json.data;
    } catch (err: any) {
      console.error(
        `[AutonomaDataService] AUTHORITATIVE asset update failed for ${asset.id}:`,
        err
      );
      throw new Error(
        err?.message ||
        `Asset ${asset.id} could not be updated in the operational database.`
      );
    }
  }

  /**
   * Archives a single asset
   */
  async archiveAsset(assetId: string): Promise<SocialAsset> {
    try {
      const res = await this.fetchWithAuth(`/api/autonoma/assets/${encodeURIComponent(assetId)}/archive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(json?.error || `Failed to archive asset ${assetId}`);
      }
      this.updateLocalAssetCache(json.data);
      return json.data;
    } catch (err: any) {
      console.error(`[AutonomaDataService] Archive asset failed for ${assetId}:`, err);
      throw new Error(err?.message || `Could not archive asset ${assetId}`);
    }
  }

  /**
   * Restores an archived asset
   */
  async restoreAsset(assetId: string): Promise<SocialAsset> {
    try {
      const res = await this.fetchWithAuth(`/api/autonoma/assets/${encodeURIComponent(assetId)}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(json?.error || `Failed to restore asset ${assetId}`);
      }
      this.updateLocalAssetCache(json.data);
      return json.data;
    } catch (err: any) {
      console.error(`[AutonomaDataService] Restore asset failed for ${assetId}:`, err);
      throw new Error(err?.message || `Could not restore asset ${assetId}`);
    }
  }

  /**
   * Batch archives or restores multiple assets
   */
  async batchArchiveAssets(assetIds: string[], archive: boolean = true): Promise<{ count: number }> {
    try {
      const res = await this.fetchWithAuth('/api/autonoma/assets/archive-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetIds, archive })
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Failed to batch archive assets');
      }
      try {
        const raw = localStorage.getItem(scopedStorageKey(STORAGE_KEY_ASSETS));
        if (raw) {
          const list: SocialAsset[] = JSON.parse(raw);
          const targetSet = new Set(assetIds);
          const timestamp = archive ? new Date().toISOString() : undefined;
          const updated = list.map(a => targetSet.has(a.id) ? { ...a, isArchived: archive, archivedAt: timestamp } : a);
          localStorage.setItem(scopedStorageKey(STORAGE_KEY_ASSETS), JSON.stringify(updated));
        }
      } catch {}
      return { count: json.count ?? assetIds.length };
    } catch (err: any) {
      console.error('[AutonomaDataService] Batch archive failed:', err);
      throw new Error(err?.message || 'Could not batch archive assets');
    }
  }

  /**
   * Permanently deletes a single asset
   */
  async deleteAssetPermanently(assetId: string): Promise<{ success: boolean; deletedAssetId: string }> {
    try {
      const res = await this.fetchWithAuth(`/api/autonoma/assets/${encodeURIComponent(assetId)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' }
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `Failed to permanently delete asset ${assetId}`);
      }
      this.removeAssetFromLocalCache(assetId);
      return json;
    } catch (err: any) {
      console.error(`[AutonomaDataService] Permanent delete failed for asset ${assetId}:`, err);
      throw new Error(err?.message || `Could not permanently delete asset ${assetId}`);
    }
  }

  /**
   * Permanently deletes multiple assets
   */
  async batchDeleteAssetsPermanently(assetIds: string[]): Promise<{ count: number }> {
    try {
      const res = await this.fetchWithAuth('/api/autonoma/assets/delete-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetIds })
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Failed to permanently delete assets');
      }
      this.removeAssetsFromLocalCache(assetIds);
      return { count: json.count ?? assetIds.length };
    } catch (err: any) {
      console.error('[AutonomaDataService] Batch permanent delete failed:', err);
      throw new Error(err?.message || 'Could not permanently delete assets');
    }
  }

  /**
   * Saves a media generation record
   */
  async saveMediaRecord(media: any): Promise<any> {
    try {
      const res = await this.fetchWithAuth('/api/autonoma/media', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(media)
      });
      return await res.json();
    } catch (err) {
      console.warn('[AutonomaDataService] saveMediaRecord error:', err);
      return { success: false };
    }
  }

  /**
   * Saves a publication record
   */
  async savePublication(publication: any): Promise<any> {
    try {
      const res = await this.fetchWithAuth('/api/autonoma/publishing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(publication)
      });
      return await res.json();
    } catch (err) {
      console.warn('[AutonomaDataService] savePublication error:', err);
      return { success: false };
    }
  }

  /**
   * Saves performance telemetry
   */
  async savePerformance(performance: any): Promise<any> {
    try {
      const res = await this.fetchWithAuth('/api/autonoma/performance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(performance)
      });
      return await res.json();
    } catch (err) {
      console.warn('[AutonomaDataService] savePerformance error:', err);
      return { success: false };
    }
  }

  /**
   * Saves a daily snapshot
   */
  async saveSnapshot(snapshot: any): Promise<any> {
    try {
      const res = await this.fetchWithAuth('/api/autonoma/snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(snapshot)
      });
      return await res.json();
    } catch (err) {
      console.warn('[AutonomaDataService] saveSnapshot error:', err);
      return { success: false };
    }
  }

  /**
   * Loads Settings & Google Sheets Web App connection status
   */
  async loadSettings(): Promise<{ settings: any; googleSheetsUrl: string; hasSheetsConnection: boolean }> {
    try {
      const res = await this.fetchWithAuth('/api/autonoma/settings');
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.data) {
          if (json.data.googleSheetsUrl) {
            try {
              localStorage.setItem(STORAGE_KEY_SHEETS_URL, json.data.googleSheetsUrl);
            } catch {}
          }
          return json.data;
        }
      }
    } catch (err) {
      console.warn('[AutonomaDataService] Failed to load settings from server:', err);
    }

    const localUrl = localStorage.getItem(STORAGE_KEY_SHEETS_URL) || '';
    return {
      settings: {},
      googleSheetsUrl: localUrl,
      hasSheetsConnection: Boolean(localUrl)
    };
  }

  /**
   * Updates Settings & Google Sheets URL
   */
  async updateSettings(settings: any, googleSheetsUrl?: string): Promise<any> {
    if (googleSheetsUrl !== undefined) {
      try {
        localStorage.setItem(STORAGE_KEY_SHEETS_URL, googleSheetsUrl);
      } catch {}
    }
    try {
      const res = await this.fetchWithAuth('/api/autonoma/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings, googleSheetsUrl })
      });
      return await res.json();
    } catch (err) {
      console.warn('[AutonomaDataService] Failed to update settings on server:', err);
      return { success: false };
    }
  }

  /**
   * Tests connection to Google Sheets Web App
   */
  async testGoogleSheetsConnection(url?: string): Promise<{ success: boolean; latencyMs?: number; message: string; details?: any }> {
    try {
      const res = await fetch('/api/autonoma/test-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
      });
      const json = await res.json();
      return json;
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Network error reaching server connection tester'
      };
    }
  }

  /**
   * Initializes all 8 tables in Google Sheet and seeds baseline records
   */
  async initGoogleSheet(url?: string): Promise<{ success: boolean; message: string; data?: any }> {
    try {
      const res = await fetch('/api/autonoma/init-sheet', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
      });
      return await res.json();
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Network error triggering sheet initialization'
      };
    }
  }

  /**
   * Triggers synchronization between authoritative server store and Google Sheets
   */
  async syncGoogleSheets(): Promise<{ success: boolean; message: string; stats?: any }> {
    try {
      const res = await fetch('/api/autonoma/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      return await res.json();
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Network error triggering sync'
      };
    }
  }

  /**
   * Explicitly triggers authoritative hydration from Google Sheets into the server store
   */
  async refreshFromGoogleSheets(): Promise<{ success: boolean; campaigns: number; assets: number; error?: string }> {
    try {
      const res = await fetch('/api/autonoma/refresh-from-sheets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      const json = await res.json();
      return json;
    } catch (err: any) {
      return {
        success: false,
        campaigns: 0,
        assets: 0,
        error: err?.message || 'Failed to trigger refresh from Google Sheets'
      };
    }
  }

  /**
   * Loads recent activity logs
   */
  async loadActivityLogs(): Promise<any[]> {
    try {
      const res = await fetch('/api/autonoma/activity');
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.data)) return json.data;
      }
    } catch {}
    return [];
  }

  /**
   * Performs an operational health check on the database and Google Sheets connection
   */
  async checkHealth(): Promise<{
    success: boolean;
    database: string;
    googleSheets: {
      configured: boolean;
      connected: boolean;
      latencyMs?: number;
      error?: string;
      checkedAt: string;
    };
  }> {
    try {
      const res = await fetch('/api/autonoma/health');
      if (res.ok) {
        return await res.json();
      }
      return {
        success: false,
        database: 'ready',
        googleSheets: {
          configured: false,
          connected: false,
          error: `Health check returned HTTP ${res.status}`,
          checkedAt: new Date().toISOString()
        }
      };
    } catch (err: any) {
      return {
        success: false,
        database: 'ready',
        googleSheets: {
          configured: false,
          connected: false,
          error: err?.message || 'Network error reaching health endpoint',
          checkedAt: new Date().toISOString()
        }
      };
    }
  }

  // ==========================================
  // Local storage cache synchronization helpers
  // ==========================================

  private updateLocalCampaignCache(campaign: Campaign): void {
    try {
      const raw = localStorage.getItem(scopedStorageKey(STORAGE_KEY_CAMPAIGNS));
      const list: Campaign[] = raw ? JSON.parse(raw) : [];
      const idx = list.findIndex(c => c.id === campaign.id);
      if (idx >= 0) {
        list[idx] = campaign;
      } else {
        list.unshift(campaign);
      }
      localStorage.setItem(scopedStorageKey(STORAGE_KEY_CAMPAIGNS), JSON.stringify(list));
    } catch {}
  }

  private updateLocalAssetCache(asset: SocialAsset): void {
    try {
      const raw = localStorage.getItem(scopedStorageKey(STORAGE_KEY_ASSETS));
      const list: SocialAsset[] = raw ? JSON.parse(raw) : [];
      const idx = list.findIndex(a => a.id === asset.id);
      if (idx >= 0) {
        list[idx] = asset;
      } else {
        list.unshift(asset);
      }
      localStorage.setItem(scopedStorageKey(STORAGE_KEY_ASSETS), JSON.stringify(list));
    } catch {}
  }

  private prependLocalAssetsCache(newAssets: SocialAsset[]): void {
    try {
      const raw = localStorage.getItem(scopedStorageKey(STORAGE_KEY_ASSETS));
      const list: SocialAsset[] = raw ? JSON.parse(raw) : [];
      const newIds = new Set(newAssets.map(a => a.id));
      const filtered = list.filter(a => !newIds.has(a.id));
      const combined = [...newAssets, ...filtered];
      localStorage.setItem(scopedStorageKey(STORAGE_KEY_ASSETS), JSON.stringify(combined));
    } catch {}
  }

  private removeCampaignFromLocalCache(campaignId: string): void {
    try {
      // 1. Remove campaign
      const rawC = localStorage.getItem(scopedStorageKey(STORAGE_KEY_CAMPAIGNS));
      if (rawC) {
        const list: Campaign[] = JSON.parse(rawC);
        const filtered = list.filter(c => c.id !== campaignId);
        localStorage.setItem(scopedStorageKey(STORAGE_KEY_CAMPAIGNS), JSON.stringify(filtered));
      }
      // 2. Remove associated child assets from asset cache as well
      const rawA = localStorage.getItem(scopedStorageKey(STORAGE_KEY_ASSETS));
      if (rawA) {
        const aList: SocialAsset[] = JSON.parse(rawA);
        const filteredA = aList.filter(a => a.campaignId !== campaignId);
        localStorage.setItem(scopedStorageKey(STORAGE_KEY_ASSETS), JSON.stringify(filteredA));
      }
    } catch {}
  }

  private removeAssetFromLocalCache(assetId: string): void {
    try {
      const raw = localStorage.getItem(scopedStorageKey(STORAGE_KEY_ASSETS));
      if (raw) {
        const list: SocialAsset[] = JSON.parse(raw);
        const filtered = list.filter(a => a.id !== assetId);
        localStorage.setItem(scopedStorageKey(STORAGE_KEY_ASSETS), JSON.stringify(filtered));
      }
    } catch {}
  }

  private removeAssetsFromLocalCache(assetIds: string[]): void {
    try {
      const raw = localStorage.getItem(scopedStorageKey(STORAGE_KEY_ASSETS));
      if (raw) {
        const list: SocialAsset[] = JSON.parse(raw);
        const targetSet = new Set(assetIds);
        const filtered = list.filter(a => !targetSet.has(a.id));
        localStorage.setItem(scopedStorageKey(STORAGE_KEY_ASSETS), JSON.stringify(filtered));
      }
    } catch {}
  }

  // ==========================================
  // AUTHENTICATION & MULTI-COMPANY API
  // ==========================================

  async loginWithPassword(email: string, password: string): Promise<AuthSessionResponse> {
    const res = await fetch('/api/auth/password-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const json = await res.json();
    if (json.success && json.token) {
      this.setSessionToken(json.token);
    }
    return json;
  }

  async requestPasswordReset(email: string): Promise<{ success: boolean; message?: string; error?: string }> {
    const res = await fetch('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    return await res.json();
  }

  async validatePasswordResetToken(email: string, token: string): Promise<{ success: boolean; valid: boolean }> {
    const res = await fetch(`/api/auth/reset-token/validate?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}`);
    return await res.json().catch(() => ({ success: false, valid: false }));
  }

  async resetPassword(email: string, token: string, password: string): Promise<AuthSessionResponse> {
    const res = await fetch('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, token, password })
    });
    const json = await res.json();
    if (json.success && json.token) {
      this.setSessionToken(json.token);
    }
    return json;
  }

  async loginWithGoogle(credential: string, proposedCompanyName?: string): Promise<AuthSessionResponse> {
    const res = await fetch('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential, proposedCompanyName })
    });
    const json = await res.json();
    if (json.success && json.token) {
      this.setSessionToken(json.token);
    }
    return json;
  }

  async fixtureLogin(payload: {
    email: string;
    name?: string;
    role?: 'SUPER_ADMIN' | 'COMPANY_ADMIN' | 'MEMBER';
    companyId?: string;
    isSuperAdmin?: boolean;
    status?: 'ACTIVE' | 'SUSPENDED';
  }): Promise<AuthSessionResponse> {
    const res = await fetch('/api/auth/fixture-login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-autonoma-test-key': 'fixture-auth-verified'
      },
      body: JSON.stringify(payload)
    });
    const json = await res.json();
    if (json.success && json.token) {
      this.setSessionToken(json.token);
    }
    return json;
  }

  async getCurrentSession(): Promise<AuthSessionResponse> {
    const token = this.getSessionToken();
    if (!token) {
      return { success: false, error: 'No active session' };
    }
    try {
      const res = await fetch('/api/auth/me', {
        headers: this.getAuthHeaders()
      });
      if (!res.ok) {
        if (res.status === 401) {
          this.setSessionToken(null);
        }
        const errJson = await res.json().catch(() => null);
        return { success: false, error: errJson?.message || 'Session expired' };
      }
      return await res.json();
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to check session' };
    }
  }

  async switchCompany(companyId: string): Promise<{ success: boolean; activeCompany?: Company; role?: UserRole; error?: string }> {
    try {
      const res = await fetch('/api/auth/switch-company', {
        method: 'POST',
        headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ companyId })
      });
      return await res.json();
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to switch company' };
    }
  }

  async logout(): Promise<void> {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: this.getAuthHeaders()
      });
    } catch {}
    this.setSessionToken(null);
    this.setActiveCompanyContext(null);
  }

  async submitAccessRequest(proposedCompanyName: string): Promise<{ success: boolean; data?: ApprovalRequest; error?: string }> {
    try {
      const res = await fetch('/api/auth/submit-request', {
        method: 'POST',
        headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ proposedCompanyName })
      });
      return await res.json();
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to submit request' };
    }
  }

  // Super Admin workspace methods
  async getAdminRequests(): Promise<ApprovalRequest[]> {
    const res = await fetch('/api/admin/requests', { headers: this.getAuthHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return json.data || [];
  }

  async approveRequest(
    requestId: string,
    targetCompanyId: string,
    role: 'COMPANY_ADMIN' | 'MEMBER',
    newCompanyName?: string
  ): Promise<any> {
    const res = await fetch(`/api/admin/requests/${encodeURIComponent(requestId)}/approve`, {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ targetCompanyId, role, newCompanyName })
    });
    return await res.json();
  }

  async rejectRequest(requestId: string): Promise<any> {
    const res = await fetch(`/api/admin/requests/${encodeURIComponent(requestId)}/reject`, {
      method: 'POST',
      headers: this.getAuthHeaders()
    });
    return await res.json();
  }

  async getAdminCompanies(): Promise<Company[]> {
    const res = await fetch('/api/admin/companies', { headers: this.getAuthHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return json.data || [];
  }

  async createAdminCompany(name: string): Promise<Company> {
    const res = await fetch('/api/admin/companies', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name })
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to create company');
    return json.data;
  }

  async updateAdminCompany(companyId: string, updates: Partial<Company>): Promise<Company> {
    const res = await fetch(`/api/admin/companies/${encodeURIComponent(companyId)}`, {
      method: 'PUT',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(updates)
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to update company');
    return json.data;
  }


  async deleteAdminCompany(companyId: string): Promise<{ success: boolean; deletedCampaigns?: number; deletedAssets?: number; deletedMemberships?: number }> {
    const res = await fetch(`/api/admin/companies/${encodeURIComponent(companyId)}`, {
      method: 'DELETE',
      headers: this.getAuthHeaders()
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to delete company');
    return json;
  }

  async getAdminUsers(): Promise<User[]> {
    const res = await fetch('/api/admin/users', { headers: this.getAuthHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return json.data || [];
  }

  async suspendUser(userId: string, status: 'ACTIVE' | 'SUSPENDED'): Promise<any> {
    const res = await fetch(`/api/admin/users/${encodeURIComponent(userId)}/suspend`, {
      method: 'PUT',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ status })
    });
    return await res.json();
  }


  async deleteAdminUser(userId: string): Promise<{ success: boolean; deletedMemberships?: number }> {
    const res = await fetch(`/api/admin/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      headers: this.getAuthHeaders()
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to delete user');
    return json;
  }

  // Company Admin workspace methods
  async getCompanyMembers(): Promise<Membership[]> {
    const res = await fetch('/api/company/members', { headers: this.getAuthHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return json.data || [];
  }

  async addCompanyMember(
    email: string,
    name: string,
    role: 'COMPANY_ADMIN' | 'MEMBER'
  ): Promise<Membership & { emailDelivery?: any }> {
    const res = await fetch('/api/company/members', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ email, name, role })
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to add member');
    return { ...json.data, emailDelivery: json.emailDelivery };
  }

  async updateCompanyMemberRole(membershipId: string, role: 'COMPANY_ADMIN' | 'MEMBER'): Promise<Membership> {
    const res = await fetch(`/api/company/members/${encodeURIComponent(membershipId)}`, {
      method: 'PUT',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ role })
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to update member');
    return json.data;
  }

  async removeCompanyMember(membershipId: string): Promise<void> {
    const res = await fetch(`/api/company/members/${encodeURIComponent(membershipId)}`, {
      method: 'DELETE',
      headers: this.getAuthHeaders()
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to remove member');
  }

  async resendMemberInvite(membershipId: string): Promise<{ success: boolean; data: Membership; emailDelivery: any }> {
    const res = await fetch(`/api/company/members/${encodeURIComponent(membershipId)}/resend-invite`, {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' })
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to resend invitation email');
    return json;
  }

  async analyzeBrandPdf(file: File): Promise<{
    success: boolean;
    suggestions: any;
    extractedSummary?: string;
    pageCount?: number;
    rawTextSnippet?: string;
  }> {
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });

    const res = await fetch('/api/company/analyze-brand-pdf', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ pdfBase64: base64 })
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to analyze brand guidelines PDF');
    return json;
  }

  async getAiProviders(): Promise<{
    success: boolean;
    aiProviders: any;
    emailConfig: any;
  }> {
    const res = await fetch('/api/ai/providers', { headers: this.getAuthHeaders() });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to load AI provider settings');
    return json;
  }

  async updateAiProviders(updates: { aiProviders?: any; emailConfig?: any; googleDrive?: any }): Promise<any> {
    const res = await fetch('/api/ai/providers', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(updates)
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to save provider settings');
    return json;
  }

  async testAiProvider(providerId: string, apiKey?: string): Promise<{
    success: boolean;
    provider: string;
    message: string;
    latencyMs?: number;
  }> {
    const res = await fetch('/api/ai/providers/test', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ providerId, apiKey })
    });
    const json = await res.json();
    return json;
  }

  async testEmailDelivery(targetEmail?: string, config?: any): Promise<{
    success: boolean;
    provider: string;
    message: string;
    latencyMs?: number;
  }> {
    const res = await fetch('/api/email/test', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ targetEmail, config })
    });
    const json = await res.json();
    return json;
  }

  async updateCompanySettings(name: string): Promise<Company> {
    const res = await fetch('/api/company/settings', {
      method: 'PUT',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name })
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to update company settings');
    return json.data;
  }

  async getCompanyProfile(): Promise<{ company: Company; profile: CompanyProfile }> {
    const res = await fetch('/api/company/profile', { headers: this.getAuthHeaders() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to fetch company profile');
    return json.data;
  }

  async updateCompanyProfile(name: string, profile: Partial<CompanyProfile>): Promise<Company> {
    const res = await fetch('/api/company/profile', {
      method: 'PUT',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name, profile })
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to update company profile');
    return json.data;
  }

  async improveCompanyDescription(params: {
    currentDescription: string;
    organizationType?: string;
    offerings?: string;
    audience?: string;
  }): Promise<{ original: string; improved: string }> {
    return companyAiRequest('/api/company/improve-description', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(params)
    }, 18_000, 'Description improvement did not finish. Your existing text is unchanged.');
  }

  async analyzeCompanyWebsite(params: {
    websiteUrl?: string;
    pastedText?: string;
  }): Promise<{
    summary: CompanyUnderstoodSummary;
    inferredProfile?: InferredCompanyProfile;
    profile?: CompanyProfile;
    company?: Company;
    brandSuggestions?: {
      primaryColor?: string;
      secondaryColor?: string;
      headingFont?: string;
      visualTone?: string;
    };
    message?: string;
    evidenceOnly?: boolean;
  }> {
    return companyAiRequest('/api/company/analyze-website', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(params)
    }, 27_000, 'Analysis did not finish. Retry the website or paste your About or Services text.');
  }

  async getLatestCampaignGenerationJob(campaignId: string): Promise<any | null> {
    const res = await this.fetchWithAuth(`/api/campaign/generation-jobs/latest?campaignId=${encodeURIComponent(campaignId)}`);
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      throw new Error(json?.message || json?.error || 'Could not read campaign generation progress.');
    }
    return json.job || null;
  }

  async startCampaignGenerationJob(campaignId: string): Promise<any> {
    const res = await this.fetchWithAuth('/api/campaign/generation-jobs/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ campaignId })
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success || !json?.job) {
      throw new Error(json?.message || json?.error || 'Could not start durable campaign generation.');
    }
    return json.job;
  }

  async processCampaignGenerationJob(
    jobId: string,
    retryFailed: boolean = false
  ): Promise<{ done: boolean; job: any; generatedThisBatch?: number }> {
    const res = await this.fetchWithAuth(
      `/api/campaign/generation-jobs/${encodeURIComponent(jobId)}/process-next`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retryFailed })
      }
    );
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      const err: any = new Error(json?.message || json?.error || 'Campaign generation batch failed.');
      err.job = json?.job;
      err.retryable = json?.retryable !== false;
      throw err;
    }
    return { done: Boolean(json.done), job: json.job, generatedThisBatch: json.generatedThisBatch };
  }

  async runCampaignGenerationJobToCompletion(
    campaignId: string,
    onProgress?: (job: any) => void
  ): Promise<{ campaign: Campaign; assets: SocialAsset[]; job: any }> {
    let job = await this.getLatestCampaignGenerationJob(campaignId);
    if (!job || job.status === 'COMPLETE' || job.status === 'CANCELLED') {
      job = await this.startCampaignGenerationJob(campaignId);
    }
    onProgress?.(job);

    let safety = 0;
    while (job.status !== 'COMPLETE' && safety < 200) {
      safety += 1;
      const hasFailed = Array.isArray(job.batches) && job.batches.some((b: any) => b.status === 'FAILED');
      const step = await this.processCampaignGenerationJob(job.jobId, hasFailed);
      job = step.job;
      onProgress?.(job);
      if (step.done || job.status === 'COMPLETE') break;
    }

    if (job.status !== 'COMPLETE') {
      throw new Error('Campaign generation is still incomplete. Your progress is saved and can be resumed.');
    }

    const [campaigns, assets] = await Promise.all([
      this.loadCampaigns(),
      this.loadAssets(campaignId)
    ]);
    const campaign = campaigns.find((item) => item.id === campaignId);
    if (!campaign) throw new Error('Campaign completed but could not be reloaded.');
    return { campaign, assets, job };
  }

  async retryCampaignGeneration(campaignId: string): Promise<{ campaign: Campaign; assets: SocialAsset[] }> {
    const existingJob = await this.getLatestCampaignGenerationJob(campaignId).catch(() => null);
    if (existingJob && existingJob.status !== 'COMPLETE' && existingJob.status !== 'CANCELLED') {
      const resumed = await this.runCampaignGenerationJobToCompletion(campaignId);
      return { campaign: resumed.campaign, assets: resumed.assets };
    }

    const res = await this.fetchWithAuth('/api/campaign/retry-synthesis', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ campaignId })
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      throw new Error(json?.message || json?.error || 'Campaign synthesis retry failed');
    }
    this.updateLocalCampaignCache(json.campaign);
    return {
      campaign: json.campaign,
      assets: json.assets || []
    };
  }

  async confirmCompanyContext(summary: Partial<CompanyUnderstoodSummary>): Promise<{
    success: boolean;
    data: Company;
    confirmedContext: CompanyUnderstoodSummary;
  }> {
    const res = await fetch('/api/company/confirm-context', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ summary })
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error || 'Failed to confirm company context');
    return json;
  }

  // ==========================================
  // DATA IMPORT & KNOWLEDGE SERVICE METHODS
  // ==========================================

  async inspectImportFiles(
    files: Array<{ fileName: string; fileData: string; size: number; mimeType?: string }>,
    sessionId?: string
  ): Promise<{ success: boolean; sessionId: string; inspections: StagedFileInspection[]; errors?: string[] }> {
    const res = await fetch('/api/import/inspect', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ files, sessionId })
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to inspect files');
    return json;
  }

  async confirmImport(payload: {
    sessionId: string;
    sourceIds: string[];
    choices: Record<string, ImportUserChoice>;
    campaignId?: string;
  }): Promise<{
    success: boolean;
    importedSources: DbKnowledgeSourceRow[];
    contactsInserted: number;
    contactsUpdated: number;
    knowledgeItemsCreated: number;
    audienceListsCreated: number;
    campaignContextsCreated: number;
  }> {
    const res = await fetch('/api/import/confirm', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Import could not be completed.');
    return json;
  }

  async cancelImport(sessionId: string): Promise<void> {
    await fetch('/api/import/cancel', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sessionId })
    }).catch(() => {});
  }

  async getKnowledgeSources(companyId?: string): Promise<DbKnowledgeSourceRow[]> {
    const url = companyId ? `/api/knowledge-sources?organizationId=${encodeURIComponent(companyId)}` : '/api/knowledge-sources';
    const res = await fetch(url, { headers: this.getAuthHeaders() });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to fetch knowledge sources');
    return json.sources || [];
  }

  async deleteKnowledgeSource(sourceId: string): Promise<void> {
    const res = await fetch(`/api/knowledge-sources/${encodeURIComponent(sourceId)}`, {
      method: 'DELETE',
      headers: this.getAuthHeaders()
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to delete knowledge source');
  }

  async getCompanyKnowledge(companyId?: string, category?: string): Promise<DbCompanyKnowledgeRow[]> {
    const params = new URLSearchParams();
    if (companyId) params.append('organizationId', companyId);
    if (category) params.append('category', category);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await fetch(`/api/company-knowledge${qs}`, { headers: this.getAuthHeaders() });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to fetch company knowledge');
    return json.knowledge || [];
  }

  async saveCompanyKnowledge(data: {
    category: string;
    title: string;
    content: string;
    structuredJson?: any;
    sourceId?: string;
    organizationId?: string;
    companyId?: string;
  }): Promise<DbCompanyKnowledgeRow> {
    const res = await fetch('/api/company-knowledge', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(data)
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to save company knowledge');
    return json.item;
  }

  async deleteCompanyKnowledge(knowledgeId: string): Promise<void> {
    const res = await fetch(`/api/company-knowledge/${encodeURIComponent(knowledgeId)}`, {
      method: 'DELETE',
      headers: this.getAuthHeaders()
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to delete company knowledge');
  }

  async getContacts(companyId?: string, query?: string, segment?: string): Promise<DbContactRow[]> {
    const params = new URLSearchParams();
    if (companyId) params.append('organizationId', companyId);
    if (query) params.append('query', query);
    if (segment) params.append('segment', segment);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await fetch(`/api/contacts${qs}`, { headers: this.getAuthHeaders() });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to fetch contacts');
    return json.contacts || [];
  }

  async saveContact(data: Partial<DbContactRow> & { organizationId?: string; companyId?: string }): Promise<DbContactRow> {
    const res = await fetch('/api/contacts', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(data)
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to save contact');
    return json.contact;
  }

  async deleteContact(contactId: string): Promise<void> {
    const res = await fetch(`/api/contacts/${encodeURIComponent(contactId)}`, {
      method: 'DELETE',
      headers: this.getAuthHeaders()
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to delete contact');
  }

  async getAudienceLists(companyId?: string): Promise<DbAudienceListRow[]> {
    const url = companyId ? `/api/audience-lists?organizationId=${encodeURIComponent(companyId)}` : '/api/audience-lists';
    const res = await fetch(url, { headers: this.getAuthHeaders() });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to fetch audience lists');
    return json.lists || [];
  }

  async saveAudienceList(data: {
    name: string;
    description?: string;
    listType?: string;
    memberContactIds?: string[];
    organizationId?: string;
    companyId?: string;
  }): Promise<DbAudienceListRow> {
    const res = await fetch('/api/audience-lists', {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(data)
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to save audience list');
    return json.list;
  }

  async getAudienceListMembers(listId: string): Promise<{ contactIds: string[]; contacts: DbContactRow[] }> {
    const res = await fetch(`/api/audience-lists/${encodeURIComponent(listId)}/members`, { headers: this.getAuthHeaders() });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to fetch audience list members');
    return { contactIds: json.contactIds || [], contacts: json.contacts || [] };
  }

  async deleteAudienceList(listId: string): Promise<void> {
    const res = await fetch(`/api/audience-lists/${encodeURIComponent(listId)}`, {
      method: 'DELETE',
      headers: this.getAuthHeaders()
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to delete audience list');
  }

  async getCampaignContextSources(campaignId: string): Promise<DbCampaignContextSourceRow[]> {
    const res = await fetch(`/api/campaigns/${encodeURIComponent(campaignId)}/context-sources`, { headers: this.getAuthHeaders() });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to fetch campaign context sources');
    return json.sources || [];
  }

  async attachCampaignContextSource(campaignId: string, data: {
    sourceId: string;
    useMode?: string;
    summary?: string;
    contextJson?: any;
  }): Promise<DbCampaignContextSourceRow> {
    const res = await fetch(`/api/campaigns/${encodeURIComponent(campaignId)}/context-sources`, {
      method: 'POST',
      headers: this.getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(data)
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to attach campaign context');
    return json.source;
  }

  async detachCampaignContextSource(campaignId: string, id: string): Promise<void> {
    const res = await fetch(`/api/campaigns/${encodeURIComponent(campaignId)}/context-sources/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: this.getAuthHeaders()
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Failed to detach campaign context');
  }
}

export const autonomaDataService = new AutonomaDataService();
