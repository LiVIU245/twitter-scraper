/**
 * Cryptographic primitives for XChat end-to-end encrypted direct messages.
 *
 * All algorithms here were verified against the official web client:
 * - Conversation keys are wrapped for each participant with an ephemeral
 *   P-256 ECDH exchange, a SHA-256 KDF, and AES-128-GCM.
 * - Message contents and franking nonces are encrypted with libsodium
 *   `crypto_secretbox_easy` (XSalsa20-Poly1305) under the conversation key.
 * - Message events are signed with ECDSA P-256/SHA-256 (raw r‖s signatures).
 */

import { createECDH, createHash, randomBytes } from 'node:crypto';
import sodium from 'libsodium-wrappers';

const subtle = globalThis.crypto.subtle;

export function b64encode(data: Uint8Array): string {
  return Buffer.from(data).toString('base64');
}

export function b64decode(data: string): Uint8Array {
  return new Uint8Array(Buffer.from(data, 'base64'));
}

export function b64urlEncode(data: Uint8Array): string {
  return Buffer.from(data).toString('base64url');
}

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(data).digest());
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function int32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setInt32(0, value, false);
  return out;
}

async function ready(): Promise<void> {
  await sodium.ready;
}

/** Derives the uncompressed P-256 public point for a private scalar. */
export function publicKeyFromScalar(scalar: Uint8Array): Uint8Array {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(scalar));
  return new Uint8Array(ecdh.getPublicKey());
}

/**
 * Reconstructs a private CryptoKey from a raw 32-byte scalar and the
 * corresponding public key in SPKI format (as returned by GetPublicKeysQuery).
 */
export async function importPrivateKey(
  scalar: Uint8Array,
  publicSpki: Uint8Array,
  kind: 'ECDH' | 'ECDSA',
): Promise<CryptoKey> {
  const publicKey = await subtle.importKey(
    'spki',
    publicSpki,
    { name: kind, namedCurve: 'P-256' },
    true,
    kind === 'ECDH' ? [] : ['verify'],
  );
  const jwk = await subtle.exportKey('jwk', publicKey);
  return subtle.importKey(
    'jwk',
    {
      crv: 'P-256',
      ext: true,
      kty: 'EC',
      d: b64urlEncode(scalar),
      x: jwk.x,
      y: jwk.y,
    },
    { name: kind, namedCurve: 'P-256' },
    false,
    kind === 'ECDH' ? ['deriveBits'] : ['sign'],
  );
}

/**
 * KDF shared by conversation-key wrapping and unwrapping:
 * SHA-256(sharedSecret ‖ int32BE(1) ‖ ephemeralPublicKey), split into an
 * AES-128 key (first 16 bytes) and a GCM IV (last 16 bytes).
 */
function deriveWrapKeyAndIv(
  sharedSecret: Uint8Array,
  ephemeralPublic: Uint8Array,
): { key: Uint8Array; iv: Uint8Array } {
  const digest = sha256(concatBytes(sharedSecret, int32be(1), ephemeralPublic));
  return { key: digest.slice(0, 16), iv: digest.slice(16, 32) };
}

/**
 * Decrypts the sender's copy of a conversation key from a key-change event.
 * `wrapped` is the 113-byte value: ephemeral public key (65) ‖ ciphertext+tag (48).
 */
export async function unwrapConversationKey(
  wrapped: Uint8Array,
  ecdhPrivateKey: CryptoKey,
): Promise<Uint8Array> {
  const ephemeralPublic = wrapped.slice(0, 65);
  const ciphertext = wrapped.slice(65);

  const peerKey = await subtle.importKey(
    'raw',
    ephemeralPublic,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const sharedSecret = new Uint8Array(
    await subtle.deriveBits(
      { name: 'ECDH', public: peerKey },
      ecdhPrivateKey,
      256,
    ),
  );

  const { key, iv } = deriveWrapKeyAndIv(sharedSecret, ephemeralPublic);
  const aesKey = await subtle.importKey(
    'raw',
    key,
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  );
  const plaintext = await subtle.decrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    ciphertext,
  );
  return new Uint8Array(plaintext);
}

/**
 * Encrypts a conversation key for a recipient, producing the 113-byte wrapped
 * value stored in key-change events. Used when creating new conversations or
 * rotating keys.
 */
export async function wrapConversationKey(
  conversationKey: Uint8Array,
  recipientPublicRaw: Uint8Array,
): Promise<Uint8Array> {
  const ephemeral = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const ephemeralPublic = new Uint8Array(
    await subtle.exportKey('raw', ephemeral.publicKey),
  );
  const recipientKey = await subtle.importKey(
    'raw',
    recipientPublicRaw,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const sharedSecret = new Uint8Array(
    await subtle.deriveBits(
      { name: 'ECDH', public: recipientKey },
      ephemeral.privateKey,
      256,
    ),
  );

  const { key, iv } = deriveWrapKeyAndIv(sharedSecret, ephemeralPublic);
  const aesKey = await subtle.importKey(
    'raw',
    key,
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  );
  const ciphertext = new Uint8Array(
    await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, conversationKey),
  );
  return concatBytes(ephemeralPublic, ciphertext);
}

/** Encrypts plaintext with the conversation key; output is nonce ‖ box. */
export async function secretboxEncrypt(
  plaintext: Uint8Array,
  conversationKey: Uint8Array,
): Promise<Uint8Array> {
  await ready();
  const nonce = randomBytes(24);
  const box = sodium.crypto_secretbox_easy(plaintext, nonce, conversationKey);
  return concatBytes(nonce, box);
}

/** Decrypts a nonce ‖ box payload produced with the conversation key. */
export async function secretboxDecrypt(
  payload: Uint8Array,
  conversationKey: Uint8Array,
): Promise<Uint8Array> {
  await ready();
  const nonce = payload.slice(0, 24);
  const box = payload.slice(24);
  return sodium.crypto_secretbox_open_easy(box, nonce, conversationKey);
}

/**
 * Computes the message franking tag (event field 108.1): a SHA-256 commitment
 * over the plaintext contents, media hashes, a random nonce, and identifiers.
 */
export function computeFrankingTag(
  contents: Uint8Array,
  mediaHashes: Uint8Array[],
  frankingNonce: Uint8Array,
  messageId: string,
  conversationId: string,
): Uint8Array {
  const encoder = new TextEncoder();
  const conversationIdBytes = encoder.encode(conversationId);
  return sha256(
    concatBytes(
      encoder.encode('xchat-franking'),
      sha256(contents),
      int32be(mediaHashes.length),
      ...mediaHashes,
      frankingNonce,
      encoder.encode(messageId),
      int32be(conversationIdBytes.length),
      conversationIdBytes,
    ),
  );
}

export interface MessageSignatureInput {
  messageId: string;
  senderId: string;
  conversationId: string;
  conversationKeyVersion: string;
  /** The encrypted contents (event field 100). */
  encryptedContents: Uint8Array;
}

/** The text a MessageCreateEvent signature is computed over. */
export function messageSignatureString(input: MessageSignatureInput): string {
  return [
    'MessageCreateEvent',
    input.messageId,
    input.senderId,
    input.conversationId,
    input.conversationKeyVersion,
    // Unpadded: the web client strips '=' here, and X rejects the event
    // (failure code 13) if the padded form is signed.
    b64encode(input.encryptedContents).replace(/=+$/, ''),
  ].join(',');
}

/** Signs a MessageCreateEvent; returns the raw 64-byte r‖s signature. */
export async function signMessageCreateEvent(
  input: MessageSignatureInput,
  signingPrivateKey: CryptoKey,
): Promise<Uint8Array> {
  const signature = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    signingPrivateKey,
    new TextEncoder().encode(messageSignatureString(input)),
  );
  return new Uint8Array(signature);
}
