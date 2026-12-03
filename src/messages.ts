import {
  addApiFeatures,
  bearerToken2,
  requestApi,
  RequestApiResult,
} from './api';
import { Headers } from 'headers-polyfill';
import { TwitterAuth } from './auth';
import { apiRequestFactory } from './api-data';
import { parseEngagementimeline } from './timeline-relationship';
import { TimelineData } from './timeline-v2';
import { Platform } from './platform';
import {
  recoverXChatKeys,
  XChatPublicKeysResponse,
  XChatRecoveredKeys,
} from './xchat/keys';
import {
  getConversationContext,
  getSendFailureCode,
} from './xchat/conversation';
import { unwrapConversationKey } from './xchat/crypto';
import {
  buildPlaintextSendMessageVariables,
  buildSendMessageVariables,
  SendMessageVariables,
} from './xchat/message';

export interface Retweet {
  name?: string;
  id?: string;
}

export interface DmAvPermissionResult {
  __typename: 'XChatAVPermissionsResult';
  can_dm: boolean;
  can_x_call: boolean;
  can_x_call_p2p: boolean;
  error_code?: string;
  user_id_results: {
    __typename: 'UserResults';
    rest_id: string;
  };
}

export interface DmAvPermissionsResponse {
  data?: {
    get_av_permissions?: {
      __typename: 'XChatAVPermissionsResponse';
      result: DmAvPermissionResult[];
    };
  };
}

export interface XChatTokenResponse {
  data?: {
    user_get_x_chat_auth_token?: {
      __typename: 'XChatGetAuthTokenResponse';
      token: string;
    };
  };
}

export interface DmPermission {
  userId: string;
  canDm: boolean;
  canCall: boolean;
  canCallP2p: boolean;
  errorCode?: string;
}

function generateUUID() {
  let dt = new Date().getTime();
  const uuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(
    /[xy]/g,
    function (c) {
      const r = (dt + Math.random() * 16) % 16 | 0;
      dt = Math.floor(dt / 16);
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    },
  );
  return uuid;
}

export async function sendDM(
  params: object,
  auth: TwitterAuth,
): Promise<RequestApiResult<any> | null> {
  if (!auth.isLoggedIn()) {
    throw new Error('Scraper is not logged-in for profile following.');
  }

  const messageRequest = apiRequestFactory.createMessageRequest();

  //generate uuid
  const uuid = generateUUID();

  const body = {
    cards_platform: 'Web-12',
    dm_users: false,
    include_cards: 1,
    include_quote_count: true,
    recipient_ids: false,
    request_id: uuid,
    ...params,
  };

  const res = await requestApi<TimelineData>(
    messageRequest.toRequestUrl(),
    auth,
    'POST',
    new Platform(),
    new Headers(),
    bearerToken2,
    body,
  );

  if (!res.success) {
    throw res.err;
  }

  if (!res.value) {
    return null;
  }

  return res;
}

/**
 * Checks whether the given users can receive DMs (and audio/video calls)
 * from the authenticated account.
 */
export async function getDmPermissions(
  recipientIds: string[],
  auth: TwitterAuth,
): Promise<DmPermission[] | null> {
  if (!auth.isLoggedIn()) {
    throw new Error('Scraper is not logged-in for DM permissions check.');
  }

  const permissionsRequest = apiRequestFactory.createDmAvPermissionsRequest();
  permissionsRequest.variables.recipient_ids = recipientIds;

  const res = await requestApi<DmAvPermissionsResponse>(
    permissionsRequest.toRequestUrl(),
    auth,
    'GET',
    new Platform(),
    new Headers(),
    bearerToken2,
  );

  if (!res.success) {
    throw res.err;
  }

  const results = res.value?.data?.get_av_permissions?.result;
  if (!results) {
    return null;
  }

  return results.map((result) => ({
    userId: result.user_id_results.rest_id,
    canDm: result.can_dm,
    canCall: result.can_x_call,
    canCallP2p: result.can_x_call_p2p,
    errorCode: result.error_code,
  }));
}

/**
 * Generates an XChat auth token for the authenticated account.
 */
export async function generateXChatToken(
  auth: TwitterAuth,
): Promise<string | null> {
  if (!auth.isLoggedIn()) {
    throw new Error('Scraper is not logged-in for XChat token generation.');
  }

  const tokenRequest = apiRequestFactory.createGenerateXChatTokenRequest();

  // The web client sends variables as a JSON-encoded string, not an object.
  const body = {
    variables: '{}',
  };

  const res = await requestApi<XChatTokenResponse>(
    tokenRequest.toRequestUrl(),
    auth,
    'POST',
    new Platform(),
    new Headers(),
    bearerToken2,
    body,
  );

  if (!res.success) {
    throw res.err;
  }

  const token = res.value?.data?.user_get_x_chat_auth_token?.token;
  if (!token) {
    return null;
  }

  return token;
}

export interface XChatConversationPageResponse {
  data?: {
    get_conversation_page?: {
      __typename: string;
      encoded_message_events?: string[];
      has_more?: boolean;
    };
  };
}

export interface XChatSendMessageResponse {
  data?: {
    xchat_send_create_message_event?: {
      __typename: string;
      encoded_message_event?: string;
    };
  };
}

export interface XChatUnlockResult {
  userId: string;
  keyVersion: string;
}

/**
 * X accepted the request but rejected the message: the response event holds a
 * failure code instead of the stored message, so nothing was delivered.
 */
export class XChatSendError extends Error {
  constructor(readonly code: number, readonly conversationId: string) {
    super(
      `XChat rejected the message in conversation ${conversationId} (failure code ${code}).`,
    );
    this.name = 'XChatSendError';
  }
}

const xchatSessions = new WeakMap<TwitterAuth, XChatRecoveredKeys>();

const XCHAT_NO_CURSOR = '9223372036854775807';

async function getAuthUserId(auth: TwitterAuth): Promise<string> {
  const cookies = await auth.cookieJar().getCookies('https://x.com');
  const twid = cookies.find((cookie) => cookie.key === 'twid');
  const match = twid && decodeURIComponent(twid.value).match(/u=(\d+)/);
  if (!match) {
    throw new Error(
      'Could not determine the authenticated user id (twid cookie).',
    );
  }
  return match[1];
}

/**
 * Fetches XChat public keys (and Juicebox recovery tokens) for the given
 * user ids.
 */
export async function getXChatPublicKeys(
  userIds: string[],
  auth: TwitterAuth,
): Promise<XChatPublicKeysResponse | null> {
  if (!auth.isLoggedIn()) {
    throw new Error('Scraper is not logged-in for XChat public keys.');
  }

  const keysRequest = apiRequestFactory.createGetPublicKeysRequest();
  keysRequest.variables.ids = userIds;
  keysRequest.variables.include_juicebox_tokens = true;

  const res = await requestApi<XChatPublicKeysResponse>(
    keysRequest.toRequestUrl(),
    auth,
    'GET',
    new Platform(),
    new Headers(),
    bearerToken2,
  );

  if (!res.success) {
    throw res.err;
  }

  return res.value ?? null;
}

/**
 * Unlocks XChat for the authenticated account by recovering its private keys
 * with the XChat PIN. The keys are kept in memory (per auth instance) for
 * subsequent {@link sendXChatDM} calls; the PIN itself is never stored.
 */
export async function unlockXChat(
  pin: string,
  auth: TwitterAuth,
): Promise<XChatUnlockResult> {
  if (!auth.isLoggedIn()) {
    throw new Error('Scraper is not logged-in for XChat unlock.');
  }

  const userId = await getAuthUserId(auth);
  const publicKeys = await getXChatPublicKeys([userId], auth);
  if (!publicKeys) {
    throw new Error('Failed to fetch XChat public keys.');
  }

  const keys = await recoverXChatKeys(pin, publicKeys);
  xchatSessions.set(auth, keys);
  return { userId: keys.userId, keyVersion: keys.keyVersion };
}

/**
 * Sends an XChat direct message. Existing conversations use end-to-end
 * encryption; a conversation without a key event is started with the same
 * plaintext message-request event as the X web client. On the first call for
 * an auth instance, `params.pin` is used to recover the account's private keys
 * (see {@link unlockXChat}); later calls reuse the in-memory keys and don't
 * need the PIN.
 */
export async function sendXChatDM(
  params: { conversationId: string; text: string; pin?: string },
  auth: TwitterAuth,
): Promise<RequestApiResult<XChatSendMessageResponse> | null> {
  if (!auth.isLoggedIn()) {
    throw new Error('Scraper is not logged-in for XChat send.');
  }

  let session = xchatSessions.get(auth);
  if (!session) {
    if (!params.pin) {
      throw new Error(
        'XChat is locked. Pass your XChat PIN as params.pin to unlock it.',
      );
    }
    await unlockXChat(params.pin, auth);
    session = xchatSessions.get(auth);
  }
  if (!session) {
    throw new Error('XChat unlock failed.');
  }

  const pageRequest = apiRequestFactory.createGetConversationPageRequest();
  pageRequest.variables.conversation_id = params.conversationId;
  // X no longer accepts null here. Both are "older than" cursors (the web
  // client sends the oldest sequence id it already holds); Long.MAX_VALUE
  // means nothing is held locally, so the newest page is returned.
  pageRequest.variables.min_local_sequence_id = XCHAT_NO_CURSOR;
  pageRequest.variables.min_conversation_key_version = XCHAT_NO_CURSOR;

  const pageRes = await requestApi<XChatConversationPageResponse>(
    pageRequest.toRequestUrl(),
    auth,
    'GET',
    new Platform(),
    new Headers(),
    bearerToken2,
  );
  if (!pageRes.success) {
    throw pageRes.err;
  }

  const events =
    pageRes.value?.data?.get_conversation_page?.encoded_message_events;
  const context =
    events &&
    getConversationContext(events, params.conversationId, session.userId);
  const signingContext = {
    conversationId: params.conversationId,
    senderId: session.userId,
    signingKeyVersion: session.keyVersion,
    signingPrivateKey: session.ecdsaPrivateKey,
  };

  let variables: SendMessageVariables;
  if (!context) {
    variables = await buildPlaintextSendMessageVariables(
      signingContext,
      params.text,
    );
  } else {
    const wrapped = context.keyChange.wrappedKeysByUser.get(session.userId);
    if (!wrapped) {
      return null;
    }
    const conversationKey = await unwrapConversationKey(
      wrapped,
      session.ecdhPrivateKey,
    );

    variables = await buildSendMessageVariables(
      {
        ...signingContext,
        conversationToken: context.conversationToken,
        conversationKey,
        conversationKeyVersion: context.keyChange.version,
      },
      params.text,
    );
  }

  const sendRequest = apiRequestFactory.createSendMessageCreateRequest();
  const sendRes = await requestApi<XChatSendMessageResponse>(
    sendRequest.toRequestUrl(),
    auth,
    'POST',
    new Platform(),
    new Headers(),
    bearerToken2,
    { variables: JSON.stringify(variables) },
  );
  if (!sendRes.success) {
    throw sendRes.err;
  }

  const encodedEvent =
    sendRes.value?.data?.xchat_send_create_message_event?.encoded_message_event;
  const failureCode = encodedEvent ? getSendFailureCode(encodedEvent) : null;
  if (failureCode !== null) {
    throw new XChatSendError(failureCode, params.conversationId);
  }

  return sendRes.value ? sendRes : null;
}
