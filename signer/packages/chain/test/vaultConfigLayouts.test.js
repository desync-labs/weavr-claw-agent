/**
 * stoken VaultConfig in both layouts.
 *
 * Every mainnet vault was written with the retired `next_withdrawal_id`
 * (991 bytes, `account:VaultConfig`); `migrate_vault` rewrites each one without
 * it (983 bytes, `stoken:VaultConfig`). Until the last vault is migrated, and
 * whichever layout the vendored IDL describes, readers must decode both and
 * see the same fields.
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { decode, idlFor, VAULT_CONFIG_DISCRIMINATORS } from '../src/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(HERE, 'fixtures/vault_config_legacy_mainnet.json'), 'utf8'));
const legacy = Buffer.from(fixture.account.data[0], 'base64');
const hash8 = (s) => [...createHash('sha256').update(s).digest().subarray(0, 8)];

// Account offset of pending_price's option tag; the counter follows the option and 26 more bytes.
const PENDING_PRICE_TAG = 8 + 1 + 1 + 8 + 9 * 32 + 4 * 2 + 11 * 8;
const counterAt = (data) => PENDING_PRICE_TAG + 1 + (data[PENDING_PRICE_TAG] ? 16 : 0) + 26;

/** What migrate_vault leaves: the 8 counter bytes gone, new discriminator, 983 bytes. */
function migrated(data) {
  const at = counterAt(data);
  return Buffer.concat([
    Buffer.from(VAULT_CONFIG_DISCRIMINATORS.current),
    data.subarray(8, at),
    data.subarray(at + 8),
  ]);
}

const plain = (value) => JSON.parse(JSON.stringify(value));

describe('stoken VaultConfig layouts', () => {
  it('discriminators: legacy account:VaultConfig, current stoken:VaultConfig (the IDL agrees)', () => {
    assert.deepEqual(VAULT_CONFIG_DISCRIMINATORS.legacy, hash8('account:VaultConfig'));
    assert.deepEqual(VAULT_CONFIG_DISCRIMINATORS.current, hash8('stoken:VaultConfig'));
    assert.deepEqual([...legacy.subarray(0, 8)], VAULT_CONFIG_DISCRIMINATORS.legacy);
    assert.equal(legacy.length, 991);
    const account = idlFor('stoken').accounts.find((a) => a.name === 'VaultConfig');
    assert.deepEqual(account.discriminator, VAULT_CONFIG_DISCRIMINATORS.current, 'vendored stoken IDL is the current layout');
  });

  it('a mainnet vault decodes the same before and after migrate_vault, without the counter', () => {
    const before = decode('stoken', 'vaultConfig', legacy);
    const after = decode('stoken', 'vaultConfig', migrated(legacy));
    assert.equal(migrated(legacy).length, 983);
    assert.deepEqual(plain(after), plain(before));
    assert.ok(!('nextWithdrawalId' in before) && !('nextWithdrawalId' in after));
    assert.equal(before.key.toBase58(), fixture.pubkey);
    assert.ok(before.price.gtn(0));
    assert.equal(before.schemaVersion, 2);
  });

  it('refuses bytes that are neither layout', () => {
    const bad = Buffer.from(legacy);
    bad[0] ^= 1;
    assert.throws(() => decode('stoken', 'vaultConfig', bad));
  });
});
