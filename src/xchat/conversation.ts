/**
 * Parsing for XChat conversation events. Every event returned by
 * GetConversationPageQuery / GetInitialXChatPageQuery is a base64-encoded
 * Thrift struct. The fields relevant to sending messages are:
 *
 *   1: sequence id      2: message id (UUID)   3: sender id
 *   4: conversation id  5: conversation token  6: created at (ms)
 *   7: payload variant (1 = message create, 3 = conversation key change)
 *
 * Key-change payloads carry the conversation key version and the conversation
 * key wrapped separately for each participant.
 */

import { b64decode } from './crypto';
import {
  decodeStruct,
  getI32,
  getList,
  getString,
  getStruct,
  ThriftStruct,
  ThriftType,
} from './thrift';

export interface ConversationKeyChange {
  /** The conversation key version, used as event field 101. */
  version: string;
  /** Wrapped (113-byte) conversation keys, keyed by participant user id. */
  wrappedKeysByUser: Map<string, Uint8Array>;
}

export interface ConversationContext {
  conversationId: string;
  conversationToken: string;
  keyChange: ConversationKeyChange;
}

export function decodeMessageEvent(encoded: string): ThriftStruct {
  return decodeStruct(b64decode(encoded));
}

/** Extracts the key-change payload from an event, or null for other events. */
export function getKeyChange(
  event: ThriftStruct,
): ConversationKeyChange | null {
  const payload = getStruct(event, 7);
  const keyChange = payload && getStruct(payload, 3);
  if (!keyChange) {
    return null;
  }

  const inner = getStruct(keyChange, 1) ?? keyChange;
  const version = getString(inner, 1);
  const participants = getList(inner, 2);
  if (!version || !participants) {
    return null;
  }

  const wrappedKeysByUser = new Map<string, Uint8Array>();
  for (const participant of participants.elements) {
    if (participant.type !== ThriftType.Struct) {
      continue;
    }
    const userId = getString(participant.value, 1);
    const wrapped = getString(participant.value, 2);
    if (userId && wrapped) {
      wrappedKeysByUser.set(userId, b64decode(wrapped));
    }
  }

  return { version, wrappedKeysByUser };
}

/** Compares two numeric version strings (they exceed Number precision). */
function isNewerVersion(candidate: string, current: string): boolean {
  if (candidate.length !== current.length) {
    return candidate.length > current.length;
  }
  return candidate > current;
}

/**
 * Builds the conversation context needed to send a message from a page of
 * encoded events: the conversation token, and the latest key change carrying
 * the sender's wrapped conversation key. The page can also hold events from
 * other inbox conversations, so only events of `conversationId` are used.
 */
export function getConversationContext(
  encodedEvents: string[],
  conversationId: string,
  senderId: string,
): ConversationContext | null {
  let conversationToken: string | undefined;
  let keyChange: ConversationKeyChange | null = null;

  for (const encoded of encodedEvents) {
    const event = decodeMessageEvent(encoded);
    if (getString(event, 4) !== conversationId) {
      continue;
    }
    conversationToken ??= getString(event, 5);

    // Pages are not in a fixed order: keep the newest key version, which is
    // the one the web client encrypts new messages with.
    const change = getKeyChange(event);
    if (!change || !change.wrappedKeysByUser.has(senderId)) {
      continue;
    }
    if (keyChange && !isNewerVersion(change.version, keyChange.version)) {
      continue;
    }
    keyChange = change;
  }

  if (!conversationToken || !keyChange) {
    return null;
  }

  return { conversationId, conversationToken, keyChange };
}

/**
 * The failure code in a SendMessageCreate response event, or null if X stored
 * the message. X answers a rejected send (bad signature, or a message request
 * it refuses) with success and an event whose payload variant 5 holds the
 * code, e.g. 13; a stored message has payload variant 1 instead.
 */
export function getSendFailureCode(encodedEvent: string): number | null {
  const payload = getStruct(decodeMessageEvent(encodedEvent), 7);
  const failure = payload && getStruct(payload, 5);
  if (!failure) {
    return null;
  }
  return getI32(failure, 1) ?? -1;
}
