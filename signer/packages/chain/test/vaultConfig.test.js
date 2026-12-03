/**
 * stoken VaultConfig after the phase 2 migration: one layout, 983 bytes under
 * `stoken:VaultConfig`, no `next_withdrawal_id`. The retired 991-byte
 * `account:VaultConfig` layout is refused.
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { decode, idlFor } from '../src/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(HERE, 'fixtures/vault_config_mainnet.json'), 'utf8'));
const current = Buffer.from(fixture.account.data[0], 'base64');
const hash8 = (s) => [...createHash('sha256').update(s).digest().subarray(0, 8)];

describe('stoken VaultConfig', () => {
  it('a mainnet vault is 983 bytes under stoken:VaultConfig, as the IDL says, and decodes without the counter', () => {
    assert.equal(current.length, 983);
    assert.deepEqual([...current.subarray(0, 8)], hash8('stoken:VaultConfig'));
    const account = idlFor('stoken').accounts.find((a) => a.name === 'VaultConfig');
    assert.deepEqual(account.discriminator, hash8('stoken:VaultConfig'));
    const vault = decode('stoken', 'vaultConfig', current);
    assert.equal(vault.key.toBase58(), fixture.pubkey);
    assert.ok(vault.price.gtn(0));
    assert.ok(!('nextWithdrawalId' in vault));
  });

  it('refuses the retired legacy layout', () => {
    const legacy = Buffer.concat([Buffer.from(hash8('account:VaultConfig')), current.subarray(8), Buffer.alloc(8)]);
    assert.throws(() => decode('stoken', 'vaultConfig', legacy));
  });

  it('the stoken IDL has no migration instructions any more', () => {
    const names = idlFor('stoken').instructions.map((i) => i.name);
    assert.ok(!names.includes('migrate_vault') && !names.includes('unmigrate_vault'));
  });
});
