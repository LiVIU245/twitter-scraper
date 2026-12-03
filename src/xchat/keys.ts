/**
 * XChat private key recovery. The user's two P-256 private keys (ECDH and
 * ECDSA) are backed up as a 64-byte secret in Juicebox, X's PIN-protected key
 * store. Recovering the secret with the user's XChat PIN yields the two
 * 32-byte private scalars directly; each is paired with the corresponding
 * public key from GetPublicKeysQuery to rebuild the CryptoKeys.
 */

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { importPrivateKey, publicKeyFromScalar } from './crypto';

export interface XChatPublicKeysResponse {
  data?: {
    user_results_by_rest_ids?: Array<{
      rest_id: string;
      result?: {
        get_public_keys?: {
          is_managed_pin_user: boolean;
          public_keys_with_token_map?: Array<{
            public_key_with_metadata: {
              public_key: {
                public_key: string;
                signing_public_key?: string;
              };
              version: string;
            };
            token_map: {
              key_store_token_map_json: string;
              token_map: Array<{
                key: string;
                value: { address: string; token: string };
              }>;
            };
          }>;
        };
      };
    }>;
  };
}

export interface XChatRecoveredKeys {
  userId: string;
  keyVersion: string;
  ecdhPrivateKey: CryptoKey;
  ecdsaPrivateKey: CryptoKey;
}

interface JuiceboxClient {
  recover(pin: Uint8Array, info: Uint8Array): Promise<Uint8Array>;
}

interface JuiceboxSdk {
  Client: new (configuration: unknown, previous: unknown[]) => JuiceboxClient;
  Configuration: new (value: unknown) => unknown;
  __wbg_set_wasm(exports: WebAssembly.Exports): void;
}

let sdkPromise: Promise<JuiceboxSdk> | undefined;

/**
 * Loads the Juicebox SDK in Node. The package's entry point imports the wasm
 * as an ES module (a bundler feature), so instead we instantiate it manually
 * against the bindings module.
 */
function loadSdk(): Promise<JuiceboxSdk> {
  sdkPromise ??= (async () => {
    const require = createRequire(`${process.cwd()}/noop.js`);
    const bindingsPath = require.resolve('juicebox-sdk/juicebox-sdk_bg.js');
    const sdk = (await import(bindingsPath)) as JuiceboxSdk;
    const wasmPath = require.resolve('juicebox-sdk/juicebox-sdk_bg.wasm');
    const bytes = await readFile(wasmPath);
    const { instance } = await WebAssembly.instantiate(bytes, {
      './juicebox-sdk_bg.js': sdk as unknown as Record<
        string,
        WebAssembly.ImportValue
      >,
    });
    sdk.__wbg_set_wasm(instance.exports);
    return sdk;
  })();
  return sdkPromise;
}

function b64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64'));
}

/**
 * Recovers the user's XChat private keys using their XChat PIN and a
 * GetPublicKeysQuery response for their own account (with juicebox tokens).
 * The PIN is used only for this call and is never stored.
 */
export async function recoverXChatKeys(
  pin: string,
  response: XChatPublicKeysResponse,
): Promise<XChatRecoveredKeys> {
  const userResult = response.data?.user_results_by_rest_ids?.[0];
  const keyEntries =
    userResult?.result?.get_public_keys?.public_keys_with_token_map;
  if (!userResult || !keyEntries?.length) {
    throw new Error('No XChat public keys found for this account.');
  }

  // Use the latest registered key version.
  const entry = keyEntries.reduce((latest, next) =>
    BigInt(next.public_key_with_metadata.version) >
    BigInt(latest.public_key_with_metadata.version)
      ? next
      : latest,
  );
  const { public_key_with_metadata: metadata, token_map: tokenMap } = entry;
  const keyVersion = metadata.version;
  const ecdhSpki = b64ToBytes(metadata.public_key.public_key);
  const signingSpkiB64 = metadata.public_key.signing_public_key;
  if (!signingSpkiB64) {
    throw new Error('Account has no XChat signing key registered.');
  }
  const signingSpki = b64ToBytes(signingSpkiB64);

  const sdk = await loadSdk();
  const configuration = new sdk.Configuration(
    JSON.parse(tokenMap.key_store_token_map_json),
  );

  // The SDK asks for a realm auth token through this global callback; the
  // tokens are vendored by GetPublicKeysQuery, one per realm id.
  const tokensByRealm = new Map(
    tokenMap.token_map.map((t) => [t.key, t.value.token]),
  );
  const previousGlobal = globalThis.JuiceboxGetAuthToken;
  globalThis.JuiceboxGetAuthToken = async (realmId: Uint8Array) => {
    const hex = Buffer.from(realmId).toString('hex');
    const token = tokensByRealm.get(hex);
    if (!token) {
      throw new Error(`No Juicebox auth token for realm ${hex}`);
    }
    return token;
  };

  let secret: Uint8Array;
  try {
    const client = new sdk.Client(configuration, []);
    secret = await client.recover(
      new TextEncoder().encode(pin),
      new Uint8Array(),
    );
  } finally {
    if (previousGlobal === undefined) {
      delete globalThis.JuiceboxGetAuthToken;
    } else {
      globalThis.JuiceboxGetAuthToken = previousGlobal;
    }
  }

  if (secret.length !== 64) {
    throw new Error(
      `Unexpected XChat recovered secret length ${secret.length} (expected 64).`,
    );
  }

  // The secret holds both private scalars; identify which is which by
  // deriving their public points and matching against the account's SPKIs.
  const halves = [secret.slice(0, 32), secret.slice(32, 64)];
  const ecdhPoint = ecdhSpki.slice(-65);
  const signingPoint = signingSpki.slice(-65);
  const ecdhScalar = halves.find((half) =>
    Buffer.from(publicKeyFromScalar(half)).equals(ecdhPoint),
  );
  const signingScalar = halves.find((half) =>
    Buffer.from(publicKeyFromScalar(half)).equals(signingPoint),
  );
  if (!ecdhScalar || !signingScalar) {
    throw new Error('Recovered XChat secret does not match the public keys.');
  }

  return {
    userId: userResult.rest_id,
    keyVersion,
    ecdhPrivateKey: await importPrivateKey(ecdhScalar, ecdhSpki, 'ECDH'),
    ecdsaPrivateKey: await importPrivateKey(
      signingScalar,
      signingSpki,
      'ECDSA',
    ),
  };
}

declare global {
  // eslint-disable-next-line no-var
  var JuiceboxGetAuthToken:
    | ((realmId: Uint8Array) => Promise<string>)
    | undefined;
}
