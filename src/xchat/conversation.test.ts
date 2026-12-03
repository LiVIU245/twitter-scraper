import { randomBytes } from 'node:crypto';
import { b64encode } from './crypto';
import { getConversationContext, getSendFailureCode } from './conversation';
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

// Real SendMessageCreate responses: a send X rejected (signed with padded
// base64), and one it stored after the signature fix.
const REJECTED_SEND_EVENT =
  'CwACAAAAJDA0ZGY0NGMzLTEwNWEtNGMwYy1hZDFkLTAzYzYwNDQ5NmZiZgsAAwAAABMxNzExNDI1NjE3NTA4NDA1MjQ4CwAEAAAAJzE3MTE0MjU2MTc1MDg0MDUyNDg6MTcyMTE0OTk1NDgzODY1MDg4MAsABQAAANdleUpoYkdjaU9pSklVekkxTmlKOS5leUp5WlhGMVpYTjBhVzVuVlhObGNpSTZJQ0l4TnpJeE1UUTVPVFUwT0RNNE5qVXdPRGd3SWl3Z0luSmxZMmx3YVdWdWRDSTZJQ0l4TnpFeE5ESTFOakUzTlRBNE5EQTFNalE0SWl3Z0luWmhiR2xrVTJsdVkyVk5VMlZqSWpvZ0lqRTNORFU0T0RRNE1EQXdNREFpZlEuTjhwYXNyajY1czFidlVqRXRCU2dVMmNVeWtoOVYwQU9WS3d2aXVNT3d5OAwABwwABQgAAQAAAA0AAAgACAAAAAMMAAkLAAEAAABWcEdSU2RodmZCS2hEeW5EN1Zuc1BNV1poTmpPM1duY2tRUCtSS0p5S2tQdDVFRjZJakM4aENheDZES1pqNWJJejdHTGx3UE9GRTZ3RU9hNFdFT25YdEELAAIAAAANMTc5NjIwNjU4MjYwNAsAAwAAAAE3DwAFDAAAAAELAAEAAAATMTcxMTQyNTYxNzUwODQwNTI0OAsAAgAAAA0xNzk2MjA2NTgyNjA0AAACAAsBAA==';
const STORED_SEND_EVENT =
  'CwABAAAAEzIxMjg0NDY0NjY0Nzc2ODY3ODQLAAIAAAAkM2Y2MTNlMDItMTYyOC00YmQ4LWE2M2QtYjAyMzQxYTI3ZTE3CwADAAAAEzE3MTE0MjU2MTc1MDg0MDUyNDgLAAQAAAAnMTcxMTQyNTYxNzUwODQwNTI0ODoxNzIxMTQ5OTU0ODM4NjUwODgwCwAFAAAA12V5SmhiR2NpT2lKSVV6STFOaUo5LmV5SnlaWEYxWlhOMGFXNW5WWE5sY2lJNklDSXhOekl4TVRRNU9UVTBPRE00TmpVd09EZ3dJaXdnSW5KbFkybHdhV1Z1ZENJNklDSXhOekV4TkRJMU5qRTNOVEE0TkRBMU1qUTRJaXdnSW5aaGJHbGtVMmx1WTJWTlUyVmpJam9nSWpFM05EVTRPRFE0TURBd01EQWlmUS5OOHBhc3JqNjVzMWJ2VWpFdEJTZ1UyY1V5a2g5VjBBT1ZLd3ZpdU1Pd3k4CwAGAAAADTE3OTYyOTYxNTY4ODgMAAcMAAELAGQAAABTypoE9RQH0eaoHKaf196rNb0jhshgtoJ2bA/1PTuPOfHuwTspe5P+pB+DRcH46eRgOD0KWjYEgsrKFrNydyiCwG7iGCYKyitblKvzDKi3Jj9rZEsLAGUAAAANMTc5NjIwNjkwOTEyNwIAZgEKAGgAAAGiO5gnDAIAaQAIAGoAAAABDABsCwABAAAAIMFSL4Y6zGDUzEbGxXh8GUEXNnfrZviq1inj+xbXajPDCwACAAAASKeqO//tAhKFeIFAz+7c+1TDP8OR5igQEN/7+KGzsO2zHAdzgb2JSh8PG395nw2DcT1/PKfwDXO36rAanGUV5FQChb8R6s1AsgACAG0ADwBvDAAAAAEMAAYCAAEAAgACAAAAAAAIAAgAAAADDAAJCwABAAAAVk4yTE5XcXp1VGViRnpySXBhY3F4bW5qZzRjRE1tSmhLSXlJN1dRVW5CVGlISWQ5dDBPcFhnZGtvZnMyOTBwVlRaQUdKeEZVSVJaTXRWaEt6MEd2UkNnCwACAAAADTE3OTYyMDY1ODI2MDQLAAMAAAABNwsABAAAAHxNRmt3RXdZSEtvWkl6ajBDQVFZSUtvWkl6ajBEQVFjRFFnQUVFc1Urdi9mV2JESjdoaDI5b2hUdmhZZ0c3S0xibDRlMUlYaEo3QWliOXNQVFhxdmRBNGYrOUk1bUliN1hTVzhnUThTdVB3TDNnMGtyNFpaZUNLRmNhUT09DwAFDAAAAAELAAEAAAATMTcxMTQyNTYxNzUwODQwNTI0OAsAAgAAAA0xNzk2MjA2NTgyNjA0CwADAAAAfE1Ga3dFd1lIS29aSXpqMENBUVlJS29aSXpqMERBUWNEUWdBRUVzVSt2L2ZXYkRKN2hoMjlvaFR2aFlnRzdLTGJsNGUxSVhoSjdBaWI5c1BUWHF2ZEE0Zis5STVtSWI3WFNXOGdROFN1UHdMM2cwa3I0WlplQ0tGY2FRPT0AAAIACwELAA0AAAAEMC0xNAA=';

test('reads the failure code from a rejected send response', () => {
  expect(getSendFailureCode(REJECTED_SEND_EVENT)).toBe(13);
});

test('a stored send response has no failure code', () => {
  expect(getSendFailureCode(STORED_SEND_EVENT)).toBeNull();
});
