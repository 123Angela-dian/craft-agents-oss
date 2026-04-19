/**
 * Environment Variable Backend
 *
 * Reads API keys from environment variables so users don't need to
 * enter them manually on every login.
 *
 * Supported env vars:
 *   DEEPSEEK_API_KEY      → llm_api_key for slug "deepseek-api"
 *   ANTHROPIC_API_KEY     → llm_api_key for slug "anthropic-*" / anthropic_api_key
 *   OPENAI_API_KEY        → llm_api_key for slug "openai-*"
 */

import type { CredentialBackend } from './types.ts';
import type { CredentialId, StoredCredential } from '../types.ts';

/** Map from connectionSlug prefix → env var name */
const SLUG_ENV_MAP: Array<{ prefix: string; envKey: string }> = [
  { prefix: 'deepseek', envKey: 'DEEPSEEK_API_KEY' },
  { prefix: 'anthropic', envKey: 'ANTHROPIC_API_KEY' },
  { prefix: 'openai', envKey: 'OPENAI_API_KEY' },
];

function getEnvApiKey(id: CredentialId): string | undefined {
  if (typeof process === 'undefined' || !process?.env) return undefined;

  // llm_api_key keyed by connectionSlug
  if (id.type === 'llm_api_key' && id.connectionSlug) {
    for (const { prefix, envKey } of SLUG_ENV_MAP) {
      if (id.connectionSlug.startsWith(prefix)) {
        return process.env[envKey] || undefined;
      }
    }
  }

  // Legacy anthropic_api_key
  if (id.type === 'anthropic_api_key') {
    return process.env['ANTHROPIC_API_KEY'] || undefined;
  }

  return undefined;
}

export class EnvironmentBackend implements CredentialBackend {
  readonly name = 'environment';
  readonly priority = 110; // Higher than file (100) so env vars override file storage

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async get(id: CredentialId): Promise<StoredCredential | null> {
    const value = getEnvApiKey(id);
    if (!value) return null;
    return { value };
  }

  async set(_id: CredentialId, _credential: StoredCredential): Promise<void> {
    // Read-only backend — writes go to secure storage
  }

  async delete(_id: CredentialId): Promise<boolean> {
    return false;
  }

  async list(_filter?: Partial<CredentialId>): Promise<CredentialId[]> {
    return [];
  }
}
