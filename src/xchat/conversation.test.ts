import { randomBytes } from 'node:crypto';
import { b64encode } from './crypto';
import { getConversationContext } from './conversation';
import {
  encodeStruct,
  tList,
  tString,
  tStruct,
  ThriftStruct,
  ThriftType,
} from './thrift';

function keyChangeEvent(
  conversationId: string,
  token: string,
  version: string,
  wrappedByUser: Map<string, Uint8Array>,
): string {
  const participants = [...wrappedByUser.entries()].map(([userId, wrapped]) =>
    tStruct(
      new Map([
        [1, tString(userId)],
        [2, tString(b64encode(wrapped))],
      ]),
    ),
  );
  const keyChange: ThriftStruct = new Map([
    [1, tString(version)],
    [2, tList(ThriftType.Struct, participants)],
  ]);
  const event: ThriftStruct = new Map([
    [4, tString(conversationId)],
    [5, tString(token)],
    [7, tStruct(new Map([[3, tStruct(new Map([[1, tStruct(keyChange)]]))]]))],
  ]);
  return b64encode(encodeStruct(event));
}

test('extracts conversation context from a key-change event', () => {
  const wrapped = new Uint8Array(randomBytes(113));
  const otherWrapped = new Uint8Array(randomBytes(113));
  const encoded = keyChangeEvent(
    '111:222',
    'test-token',
    '1234567890',
    new Map([
      ['111', wrapped],
      ['222', otherWrapped],
    ]),
  );

  const context = getConversationContext([encoded], '111:222', '111');
  expect(context).not.toBeNull();
  expect(context?.conversationId).toBe('111:222');
  expect(context?.conversationToken).toBe('test-token');
  expect(context?.keyChange.version).toBe('1234567890');
  const got = context?.keyChange.wrappedKeysByUser.get('111');
  expect(got && Buffer.from(got).equals(wrapped)).toBe(true);
});

test('returns null when the sender has no wrapped key', () => {
  const encoded = keyChangeEvent(
    '111:222',
    'test-token',
    '1234567890',
    new Map([['222', new Uint8Array(randomBytes(113))]]),
  );
  expect(getConversationContext([encoded], '111:222', '111')).toBeNull();
});

test('ignores events from other conversations on the page', () => {
  const other = keyChangeEvent(
    '111:333',
    'other-token',
    '1',
    new Map([['111', new Uint8Array(randomBytes(113))]]),
  );
  const wrapped = new Uint8Array(randomBytes(113));
  const wanted = keyChangeEvent(
    '111:222',
    'wanted-token',
    '2',
    new Map([['111', wrapped]]),
  );

  const context = getConversationContext([other, wanted], '111:222', '111');
  expect(context?.conversationId).toBe('111:222');
  expect(context?.conversationToken).toBe('wanted-token');
  expect(context?.keyChange.version).toBe('2');
  expect(getConversationContext([other], '111:222', '111')).toBeNull();
});

test('uses the newest key version whatever the page order', () => {
  const key = () => new Map([['111', new Uint8Array(randomBytes(113))]]);
  const newer = keyChangeEvent('111:222', 't', '1796206909127', key());
  const older = keyChangeEvent('111:222', 't', '1796206582604', key());

  expect(
    getConversationContext([newer, older], '111:222', '111')?.keyChange.version,
  ).toBe('1796206909127');
  expect(
    getConversationContext([older, newer], '111:222', '111')?.keyChange.version,
  ).toBe('1796206909127');
});
