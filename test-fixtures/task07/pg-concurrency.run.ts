import { randomBytes } from 'node:crypto';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IntegrationVaultService } from '../../src/modules/integration-vault/integration-vault.service';
import { SettingsService } from '../../src/modules/settings/settings.service';
// @ts-ignore plain ESM helper
import { run } from './pg-concurrency.mjs';

const key = randomBytes(32).toString('base64');
const ring = join(tmpdir(), `vault-ring-${process.pid}.json`);
writeFileSync(ring, JSON.stringify({ v1: key }), { mode: 0o600 });
const env = {
  VAULT_ENABLED: 'true', VAULT_ENCRYPTION_KEY: key, VAULT_ENCRYPTION_KEY_VERSION: 'v1',
  rotated: { VAULT_ENABLED: 'true', VAULT_ENCRYPTION_KEY: randomBytes(32).toString('base64'), VAULT_ENCRYPTION_KEY_VERSION: 'v2', VAULT_ENCRYPTION_KEYRING_FILE: ring },
};
run({ IntegrationVaultService, SettingsService, env })
  .catch((e: Error) => { console.error('FAIL:', e.message.split('\n')[0]); process.exitCode = 1; })
  .finally(() => unlinkSync(ring));
