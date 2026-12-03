import { randomBytes } from 'node:crypto';
import {
  b64decode,
  b64encode,
  computeFrankingTag,
  messageSignatureString,
  secretboxDecrypt,
  secretboxEncrypt,
  unwrapConversationKey,
  wrapConversationKey,
} from './crypto';
import { buildMessageContents } from './message';
import { decodeStruct, getString } from './thrift';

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

// A real send from the web client (sender 1711425617508405248), with that
// account's public signing key from GetPublicKeysQuery.
const BROWSER_SIGNING_PUBLIC_KEY_B64 =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEEsU+v/fWbDJ7hh29ohTvhYgG7KLbl4e1IXhJ7Aib9sPTXqvdA4f+9I5mIb7XSW8gQ8SuPwL3g0kr4ZZeCKFcaQ==';
const BROWSER_ENCRYPTED_CONTENTS_B64 =
  'GljSnhbbL+isJ54IUNv+YyxKn4stg8dyKcunNVqqvermcyHvr6VbxEtgHWK+pV52xrxLgPgcjePAxQEvEtY2UPazxv72ThPSYpy3ga8EFOc9Haw=';

test('signature string verifies a real web client signature', async () => {
  const input = {
    messageId: '6faf1790-1445-480f-b046-a273e5b96bf1',
    senderId: '1711425617508405248',
    conversationId: '1711425617508405248:1721149954838650880',
    conversationKeyVersion: '1796206909127',
    encryptedContents: b64decode(BROWSER_ENCRYPTED_CONTENTS_B64),
  };
  const publicKey = await globalThis.crypto.subtle.importKey(
    'spki',
    b64decode(BROWSER_SIGNING_PUBLIC_KEY_B64),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  const verified = await globalThis.crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    b64decode(
      'gFhgF+9DTYsMmz2EkaPj3DOV+ODRtzdv778ObXbJrlPbLFr+yM9BqqNLPsDaaVvJfy4yeXBkbOt++9Wp7xXa1A',
    ),
    new TextEncoder().encode(messageSignatureString(input)),
  );
  expect(verified).toBe(true);
});

test('signature string verifies a real plaintext message-request signature', async () => {
  const input = {
    messageId: 'd9528d6f-081a-4468-88fa-299507535cdd',
    senderId: '1711425617508405248',
    conversationId: '1583515943166218243:1711425617508405248',
    conversationKeyVersion: 'null',
    encryptedContents: buildMessageContents(
      'test new conversation from browser',
    ),
  };
  const signature = decodeStruct(
    b64decode(
      'CwABAAAAVjVLVisvelZ6eHdTVGpWUEdZZzM2eWJ0S2txTDF0OTYrM21PdmY3K1JEb0laUGwzdEMvKzVycVVta3ZaUTFEY2FUK2Vtei9ZdHpzK21nczltQU0veEJRCwACAAAADTE3OTYyMDY1ODI2MDQLAAMAAAABNw8ABQwAAAABCwABAAAAEzE3MTE0MjU2MTc1MDg0MDUyNDgLAAIAAAANMTc5NjIwNjU4MjYwNAAA',
    ),
  );
  const publicKey = await globalThis.crypto.subtle.importKey(
    'spki',
    b64decode(BROWSER_SIGNING_PUBLIC_KEY_B64),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  const encodedSignature = getString(signature, 1);
  expect(encodedSignature).toBeDefined();
  const verified = await globalThis.crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    b64decode(encodedSignature ?? ''),
    new TextEncoder().encode(messageSignatureString(input)),
  );
  expect(verified).toBe(true);
});
