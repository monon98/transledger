export interface ProxyEndpoint { id: string; host: string; port: number; protocol: 'http' | 'socks5'; healthy: boolean; lastCheck: number; }

export interface ProxyPool {
  enabled: boolean;
  endpoints: ProxyEndpoint[];
  importFromClashYaml(yamlText: string): void;
  healthCheck(): Promise<void>;
  pick(): ProxyEndpoint | undefined;
}

export function createProxyPool(enabled = false): ProxyPool {
  const endpoints: ProxyEndpoint[] = [];
  return {
    enabled,
    endpoints,
    importFromClashYaml(_yamlText) { /* parse proxies section; stub */ },
    async healthCheck() { for (const e of endpoints) { e.healthy = true; e.lastCheck = Date.now(); } },
    pick() { return endpoints.find(e => e.healthy); },
  };
}
