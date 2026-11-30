import type { TestTarget } from './test-target.mjs';
export function installNetworkGuard(options?: {
  target?: TestTarget; browserOrigin?: string; productionRuntime?: boolean;
}): { startProductionRedisProxy(): Promise<{ url: string; close(): void }> } | undefined;
