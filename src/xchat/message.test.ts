import { b64decode, messageSignatureString } from './crypto';
import {
  buildMessageContents,
  buildPlaintextSendMessageVariables,
} from './message';
import { decodeStruct, getString } from './thrift';

const MESSAGE_ID = 'd9528d6f-081a-4468-88fa-299507535cdd';
const CONVERSATION_ID = '1583515943166218243:1711425617508405248';
const TEXT = 'test new conversation from browser';

// Captured from the first message sent to a new conversation by X's web client.
const CAPTURED_EVENT_B64 =
  'CwBkAAAASQwAAQwAAQsAAQAAACJ0ZXN0IG5ldyBjb252ZXJzYXRpb24gZnJvbSBicm93c2VyDwACDAAAAAAPAAMMAAAAAAgABwAAAAEAAAACAGYBAgBpAAgAagAAAAEA';

test('plaintext message-request event matches the captured browser event', async () => {
  const signingKey = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify'],
  );
  const variables = await buildPlaintextSendMessageVariables(
    {
      conversationId: CONVERSATION_ID,
      senderId: '1711425617508405248',
      signingKeyVersion: '1796206582604',
      signingPrivateKey: signingKey.privateKey,
    },
    TEXT,
    MESSAGE_ID,
  );

  expect(variables).toMatchObject({
    conversation_id: CONVERSATION_ID,
    message_id: MESSAGE_ID,
    conversation_token: null,
    encoded_message_create_event: CAPTURED_EVENT_B64,
  });

  const signature = decodeStruct(
    b64decode(variables.encoded_message_event_signature),
  );
  const encodedSignature = getString(signature, 1);
  expect(encodedSignature).toBeDefined();
  const verified = await globalThis.crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    signingKey.publicKey,
    b64decode(encodedSignature ?? ''),
    new TextEncoder().encode(
      messageSignatureString({
        messageId: MESSAGE_ID,
        senderId: '1711425617508405248',
        conversationId: CONVERSATION_ID,
        conversationKeyVersion: 'null',
        encryptedContents: buildMessageContents(TEXT),
      }),
    ),
  );
  expect(verified).toBe(true);
});
