/**
 * Builders for XChat MessageCreateEvent payloads, matching the official web
 * client byte for byte: Thrift MessageContents, secretbox-encrypted contents
 * (field 100), franking data (field 108), and the event signature.
 */

import {
  b64encode,
  computeFrankingTag,
  secretboxEncrypt,
  signMessageCreateEvent,
} from './crypto';
import {
  encodeStruct,
  tBinary,
  tBool,
  tI32,
  tList,
  tString,
  tStruct,
  ThriftStruct,
  ThriftType,
} from './thrift';
import { randomBytes, randomUUID } from 'node:crypto';

/** Encodes the plaintext Thrift MessageContents for a plain-text message. */
export function buildMessageContents(text: string): Uint8Array {
  const textMessage: ThriftStruct = new Map([
    [1, tString(text)],
    [2, tList(ThriftType.Struct)],
    [3, tList(ThriftType.Struct)],
    [7, tI32(1)],
  ]);
  const contents: ThriftStruct = new Map([
    [1, tStruct(new Map([[1, tStruct(textMessage)]]))],
  ]);
  return encodeStruct(contents);
}

export interface XChatMessageContext {
  conversationId: string;
  conversationToken: string;
  conversationKey: Uint8Array;
  conversationKeyVersion: string;
  senderId: string;
  signingKeyVersion: string;
  signingPrivateKey: CryptoKey;
}

export interface SendMessageVariables {
  conversation_id: string;
  message_id: string;
  conversation_token: string | null;
  encoded_message_create_event: string;
  encoded_message_event_signature: string;
}

interface XChatSigningContext {
  conversationId: string;
  senderId: string;
  signingKeyVersion: string;
  signingPrivateKey: CryptoKey;
}

async function buildMessageEventSignature(
  context: XChatSigningContext,
  messageId: string,
  conversationKeyVersion: string,
  contents: Uint8Array,
): Promise<string> {
  const signature = await signMessageCreateEvent(
    {
      messageId,
      senderId: context.senderId,
      conversationId: context.conversationId,
      conversationKeyVersion,
      encryptedContents: contents,
    },
    context.signingPrivateKey,
  );

  const signatureStruct: ThriftStruct = new Map([
    [1, tString(b64encode(signature).replace(/=+$/, ''))],
    [2, tString(context.signingKeyVersion)],
    [3, tString('7')],
    [
      5,
      tList(ThriftType.Struct, [
        tStruct(
          new Map([
            [1, tString(context.senderId)],
            [2, tString(context.signingKeyVersion)],
          ]),
        ),
      ]),
    ],
  ]);
  return b64encode(encodeStruct(signatureStruct));
}

/**
 * Builds the plaintext event used to start a conversation and send a message
 * request. X signs these with the literal string "null" as the key version.
 */
export async function buildPlaintextSendMessageVariables(
  context: XChatSigningContext,
  text: string,
  messageId: string = randomUUID(),
): Promise<SendMessageVariables> {
  const contents = buildMessageContents(text);
  const event: ThriftStruct = new Map([
    [100, tBinary(contents)],
    [102, tBool(true)],
    [105, tBool(false)],
    [106, tI32(1)],
  ]);

  return {
    conversation_id: context.conversationId,
    message_id: messageId,
    conversation_token: null,
    encoded_message_create_event: b64encode(encodeStruct(event)),
    encoded_message_event_signature: await buildMessageEventSignature(
      context,
      messageId,
      'null',
      contents,
    ),
  };
}

/**
 * Builds the full set of variables for SendMessageCreateMutation: encrypts
 * the message contents, computes the franking data, and signs the event.
 */
export async function buildSendMessageVariables(
  context: XChatMessageContext,
  text: string,
  messageId: string = randomUUID(),
): Promise<SendMessageVariables> {
  const contents = buildMessageContents(text);

  // Field 100: the message contents, encrypted with the conversation key.
  const encryptedContents = await secretboxEncrypt(
    contents,
    context.conversationKey,
  );

  // Field 108: message franking data. The random franking nonce is itself
  // encrypted with the conversation key; the tag commits to the plaintext.
  const frankingNonce = new Uint8Array(randomBytes(32));
  const frankingTag = computeFrankingTag(
    contents,
    [],
    frankingNonce,
    messageId,
    context.conversationId,
  );
  const encryptedFrankingNonce = await secretboxEncrypt(
    frankingNonce,
    context.conversationKey,
  );

  const event: ThriftStruct = new Map([
    [100, tBinary(encryptedContents)],
    [101, tString(context.conversationKeyVersion)],
    [102, tBool(true)],
    [105, tBool(false)],
    [106, tI32(1)],
    [
      108,
      tStruct(
        new Map([
          [1, tBinary(frankingTag)],
          [2, tBinary(encryptedFrankingNonce)],
        ]),
      ),
    ],
  ]);
  const encodedEvent = encodeStruct(event);

  return {
    conversation_id: context.conversationId,
    message_id: messageId,
    conversation_token: context.conversationToken,
    encoded_message_create_event: b64encode(encodedEvent),
    encoded_message_event_signature: await buildMessageEventSignature(
      context,
      messageId,
      context.conversationKeyVersion,
      encryptedContents,
    ),
  };
}
