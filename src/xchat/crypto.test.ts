import { randomBytes } from 'node:crypto';
import {
  b64decode,
  b64encode,
  computeFrankingTag,
  secretboxDecrypt,
  secretboxEncrypt,
  unwrapConversationKey,
  wrapConversationKey,
} from './crypto';
import { buildMessageContents } from './message';

// Captured from a real XChat send of the text "test msg".
const CAPTURED_CONTENTS_B64 =
  'DAABDAABCwABAAAACHRlc3QgbXNnDwACDAAAAAAPAAMMAAAAAAgABwAAAAEAAAA=';
const CAPTURED_FRANKING_NONCE_B64 =
  '8OtvvB0VSzmFsvroMOOCiKkEngwPKf5xH58Wt/2AyGc=';
const CAPTURED_MESSAGE_ID = '54720242-5dea-435f-bff1-010b44fc8926';
const CAPTURED_CONVERSATION_ID = '1711425617508405248:1721149954838650880';
const CAPTURED_FRANKING_TAG_B64 =
  'jIX0wXO4ThP3XHK9ZAWsMlwmuxAiFhQDoNyKqbDUf3g=';

test('MessageContents encoding matches the captured plaintext', () => {
  expect(b64encode(buildMessageContents('test msg'))).toBe(
    CAPTURED_CONTENTS_B64,
  );
});

test('franking tag matches the tag from the captured send', () => {
  const tag = computeFrankingTag(
    b64decode(CAPTURED_CONTENTS_B64),
    [],
    b64decode(CAPTURED_FRANKING_NONCE_B64),
    CAPTURED_MESSAGE_ID,
    CAPTURED_CONVERSATION_ID,
  );
  expect(b64encode(tag)).toBe(CAPTURED_FRANKING_TAG_B64);
});

test('secretbox encrypt/decrypt roundtrip', async () => {
  const key = new Uint8Array(randomBytes(32));
  const plaintext = buildMessageContents('roundtrip test');
  const box = await secretboxEncrypt(plaintext, key);
  expect(box.length).toBe(24 + plaintext.length + 16);
  const opened = await secretboxDecrypt(box, key);
  expect(Buffer.from(opened).equals(Buffer.from(plaintext))).toBe(true);
});

test('conversation key wrap/unwrap roundtrip', async () => {
  const recipient = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const recipientPublic = new Uint8Array(
    await globalThis.crypto.subtle.exportKey('raw', recipient.publicKey),
  );
  const ckey = new Uint8Array(randomBytes(32));

  const wrapped = await wrapConversationKey(ckey, recipientPublic);
  expect(wrapped.length).toBe(113);
  expect(wrapped[0]).toBe(4);

  const unwrapped = await unwrapConversationKey(wrapped, recipient.privateKey);
  expect(Buffer.from(unwrapped).equals(Buffer.from(ckey))).toBe(true);
});
