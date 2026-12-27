import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import { useAuthStore } from '@/stores';

const ACCESS_KEY = process.env.NEXT_PUBLIC_ACCESS_KEY || null;

// Use the Next.js proxy to avoid CORS — requests go to /api/kalavai/* which
// next.config.js rewrites to the actual Kalavai API server.
const API_BASE = '/api/kalavai';

class KalavaiApiClient {
  private client: AxiosInstance;

  constructor() {
    this.client = axios.create({
      baseURL: API_BASE,
      headers: {
        'Content-Type': 'application/json',
      },
    });

    // Request interceptor to add API key
    this.client.interceptors.request.use((config) => {
      if (ACCESS_KEY) {
        config.headers['X-API-Key'] = ACCESS_KEY;
      }
      return config;
    });
  }

  // Pool Management
  async createPool(data: {
    cluster_name: string;
    ip_address: string;
    num_gpus: number;
    node_name: string;
    location: string;
  }) {
    return this.post('create_pool', data);
  }

  async joinPool(data: {
    token: string;
    ip_address?: string;
    node_name?: string;
    num_gpus?: number;
  }) {
    return this.post('join_pool', data);
  }

  async attachToPool(data: {
    token: string;
    node_name?: string;
    frontend?: boolean;
  }) {
    return this.post('attach_to_pool', data);
  }

  async stopPool(data: { skip_node_deletion?: boolean } = {}) {
    return this.post('stop_pool', data);
  }

  async deleteNodes(nodes: string[]) {
    return this.post('delete_nodes', { nodes });
  }

  async cordonNodes(nodes: string[]) {
    return this.post('cordon_nodes', { nodes });
  }

  async uncordonNodes(nodes: string[]) {
    return this.post('uncordon_nodes', { nodes });
  }

  // Auth & Status
  async getPoolToken(mode: number) {
    return this.get('get_pool_token', { params: { mode } });
  }

  async getPoolCredentials() {
    return this.get('get_pool_credentials');
  }

  async isConnected() {
    return this.get('is_connected');
  }

  async isAgentRunning() {
    return this.get('is_agent_running');
  }

  async isServer() {
    return this.get('is_server');
  }

  // Info
  async fetchDevices(nodeLabels?: Record<string, string>) {
    return this.post('fetch_devices', { node_labels: nodeLabels });
  }

  async getComputeUsage(data: {
    start_time: string;
    end_time: string;
    node_names?: string[];
    node_labels?: Record<string, string>;
    namespaces?: string[];
    step_seconds?: number;
  }) {
    return this.post('fetch_compute_usage', data);
  }

  async fetchNodesMetrics(data: {
    start_time: string;
    end_time: string;
    node_names?: string[];
    node_labels?: Record<string, string>;
    resources?: string[];
    aggregate_results?: boolean;
    step?: string;
  }) {
    return this.post('fetch_nodes_metrics', data);
  }

  async fetchResources(nodes?: string[], detailed: boolean = false) {
    const payload = nodes ? { nodes, detailed } : { detailed };
    const response = await this.client.post('/fetch_resources', payload);
    return response.data;
  }

  async fetchJobNames() {
    return this.get('fetch_job_names');
  }

  async fetchGpus(available?: boolean, node_names?: string[], node_labels?: Record<string, string>) {
    return this.post('fetch_gpus', { available, node_names, node_labels });
  }

  async getGpuMetrics() {
    return this.get('get_gpu_metrics');
  }

  async fetchJobDetails(force_namespace?: string) {
    return this.get('fetch_job_details', { params: { force_namespace } });
  }

  async fetchJobLogs(
    job_name: string,
    force_namespace?: string,
    pod_name?: string,
    tail: number = 100
  ) {
    return this.get('fetch_job_logs', {
      params: { job_name, force_namespace, pod_name, tail },
    });
  }

  streamJobLogs(
    job_name: string,
    onEvent: (event: Record<string, unknown>) => void,
    opts?: { force_namespace?: string; tail?: number; signal?: AbortSignal }
  ): () => void {
    const controller = new AbortController();
    const signal = opts?.signal ?? controller.signal;
    const params = new URLSearchParams({
      job_name,
      follow: 'true',
      tail: String(opts?.tail ?? 100),
    });
    if (opts?.force_namespace) params.set('force_namespace', opts.force_namespace);
    const headers: Record<string, string> = {};
    if (ACCESS_KEY) headers['X-API-Key'] = ACCESS_KEY;
    (async () => {
      try {
        // NOTE: dedicated streaming route, NOT the /api/kalavai rewrite —
        // rewrites buffer chunked SSE; this route pipes frames through.
        const res = await fetch(`/api/kalavai/stream_job_logs?${params.toString()}`, { headers, signal });
        if (!res.ok) {
          onEvent({ error: `Stream failed: ${res.status} ${await res.text().catch(() => '')}` });
          return;
        }
        if (!res.body) {
          onEvent({ error: 'Stream failed: empty response body (proxy may have buffered it)' });
          return;
        }
        const contentType = res.headers.get('content-type') || '';
        if (!contentType.includes('text/event-stream')) {
          // Backend didn't stream (e.g. proxy buffered it into one JSON
          // response). Parse it as a one-shot snapshot instead of hanging.
          try {
            const data = await res.json();
            if (data && typeof data === 'object' && !Array.isArray(data)) {
              for (const [pod, info] of Object.entries(data as Record<string, { logs?: string; node_name?: string }>)) {
                if (pod === 'error') { onEvent({ error: String((info as unknown as { error?: unknown }).error ?? info) }); continue; }
                const logs = typeof info?.logs === 'string' ? info.logs
                  : typeof info === 'string' ? info : '';
                if (!logs) continue;
                for (const line of logs.split('\n')) {
                  onEvent({ pod, log: line, snapshot: true });
                }
              }
              onEvent({ end: true } as unknown as Record<string, unknown>);
            } else {
              onEvent({ error: `Unexpected non-stream response: ${JSON.stringify(data).slice(0, 200)}` });
            }
          } catch (e) {
            onEvent({ error: `Stream failed: non-SSE response could not be parsed (${e})` });
          }
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const lines = raw.split('\n').filter(l => l.startsWith('data:'));
            if (!lines.length) continue;
            const data = lines.map(l => l.slice(5).trim()).join('\n');
            try {
              onEvent(JSON.parse(data));
            } catch {
              onEvent({ raw: data });
            }
          }
        }
      } catch (err) {
        if ((err as Error)?.name !== 'AbortError') onEvent({ error: String(err) });
      }
    })();
    return () => controller.abort();
  }

  async fetchServiceLogs(tail: number = 100) {
    return this.get('fetch_service_logs', { params: { tail } });
  }

  async fetchJobTemplates() {
    return this.get('fetch_job_templates');
  }

  async fetchTemplateAll(name: string) {
    return this.get('fetch_template_all', { params: { name } });
  }

  async fetchTemplateValues(name: string) {
    return this.get('fetch_template_values', { params: { name } });
  }

  async fetchTemplateMetadata(name: string) {
    return this.get('fetch_template_metadata', { params: { name } });
  }

  async fetchTemplateSchema(name: string) {
    return this.get('fetch_template_schema', { params: { name } });
  }

  // Job Management
  async deployJob(data: {
    name: string;
    template_name: string;
    template_version?: string;
    values: Record<string, unknown>;
    force_namespace?: string;
    random_suffix?: boolean;
  }) {
    return this.post('deploy_job', data);
  }

  async updateJob(data: {
    name: string;
    force_namespace?: string;
    template_version?: string;
    values: Record<string, unknown>;
  }) {
    return this.post('update_job', data);
  }

  async deployCustomJob(data: {
    template_str: string;
    values: Record<string, unknown>;
    force_namespace?: string;
    default_values?: Record<string, unknown>;
  }) {
    return this.post('deploy_custom_job', data);
  }

  async deleteJob(name: string, force_namespace?: string) {
    return this.post('delete_job', { name, force_namespace });
  }

  async suspendJob(name: string, suspend: boolean, force_namespace?: string) {
    return this.post('suspend_job', { name, suspend, force_namespace });
  }

  // User Spaces
  async getAvailableUserSpaces() {
    return this.get('get_available_user_spaces');
  }

  async getUserSpaceQuota(space_name?: string) {
    console.log('[FRONTEND API DEBUG] Calling getUserSpaceQuota with space_name:', space_name);
    const result = await this.get('get_user_space_quota', { params: { space_name } });
    console.log('[FRONTEND API DEBUG] Raw API response:', result);
    console.log('[FRONTEND API DEBUG] Response type:', typeof result);
    console.log('[FRONTEND API DEBUG] Response keys:', result ? Object.keys(result) : 'null/undefined');
    
    // Handle the actual response structure: Array with objects containing status.hard and status.used
    if (Array.isArray(result) && result.length > 0) {
      const firstItem = result[0];
      console.log('[FRONTEND API DEBUG] Processing array response, first item:', firstItem);
      
      if (firstItem.status && firstItem.status.hard) {
        console.log('[FRONTEND API DEBUG] Found quota in status.hard:', firstItem.status.hard);
        console.log('[FRONTEND API DEBUG] Found usage in status.used:', firstItem.status.used);
        
        // Return a structured object that matches what the UI expects
        return {
          quota: firstItem.status.hard,
          used: firstItem.status.used,
          labels: firstItem.metadata?.labels || {}
        };
      }
    }
    
    // Fallback to original logic for backward compatibility
    if (result && typeof result === 'object') {
      if ('quota' in result) {
        console.log('[FRONTEND API DEBUG] Found quota property:', result.quota);
      } else if ('cpu' in result || 'memory' in result) {
        console.log('[FRONTEND API DEBUG] Found direct quota fields:', {
          cpu: result.cpu,
          memory: result.memory,
          'nvidia.com/gpu': result['nvidia.com/gpu'],
          'amd.com/gpu': result['amd.com/gpu']
        });
      }
    }
    
    return result;
  }

  async setUserSpaceQuota(user_id: string, quota: Record<string, string>) {
    console.log('[API DEBUG] setUserSpaceQuota called with:', { user_id, quota });
    const result = await this.post('set_user_space_quota', { user_id, quota });
    console.log('[API DEBUG] setUserSpaceQuota response:', result);
    return result;
  }

  async deleteUserSpace(user_id: string) {
    return this.delete('delete_user_space', { params: { user_id } });
  }

  // Node Labels
  async addNodeLabels(node_name: string, labels: Record<string, string>) {
    return this.post('add_node_labels', { node_name, labels });
  }

  async getNodeLabels(nodes?: string[]) {
    const params = new URLSearchParams();
    if (nodes) {
      nodes.forEach((n) => params.append('nodes', n));
    }
    const response = await this.client.get('/get_node_labels', { params });
    return response.data;
  }

  async getMaxResources(nodeLabels?: Record<string, string>, nodes?: string[]) {
    const payload: Record<string, any> = {};
    if (nodeLabels) {
      payload.node_labels = nodeLabels;
    }
    if (nodes && nodes.length > 0) {
      payload.nodes = nodes;
    }
    const response = await this.client.post('/fetch_max_resources', payload);
    return response.data;
  }

  // Agent Management
  async pauseAgent() {
    return this.post('pause_agent');
  }

  async resumeAgent() {
    return this.post('resume_agent');
  }

  // Repository Management
  async updateRepositories() {
    return this.post('update_repositories');
  }

  // IP Addresses
  async getIpAddresses(subnet?: string) {
    return this.get('get_ip_addresses', { params: { subnet } });
  }

  // Worker Config
  async generateWorkerConfig(data: {
    node_name: string;
    mode: number;
    target_platform: string;
    num_gpus: number;
    ip_address?: string;
    storage_compatible?: boolean;
  }) {
    return this.post('generate_worker_config', data);
  }

  // Health Check
  async health() {
    return this.get('health');
  }

  // Generic methods
  private async get(endpoint: string, config?: AxiosRequestConfig) {
    const response = await this.client.get(`/${endpoint}`, config);
    return response.data;
  }

  private async post(endpoint: string, data?: unknown, config?: AxiosRequestConfig) {
    const response = await this.client.post(`/${endpoint}`, data, config);
    return response.data;
  }

  private async delete(endpoint: string, config?: AxiosRequestConfig) {
    const response = await this.client.delete(`/${endpoint}`, config);
    return response.data;
  }
}

export const kalavaiApi = new KalavaiApiClient();
export default kalavaiApi;
