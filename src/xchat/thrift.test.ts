import {
  decodeStruct,
  encodeStruct,
  getBinary,
  getString,
  getStruct,
  ThriftType,
} from './thrift';

// A real MessageCreateEvent captured from XChat traffic (encrypted contents).
const CAPTURED_EVENT_B64 =
  'CwBkAAAAUzCC2227j7SF1QVFJKZrLbx+H+oS9HDL4uLDyv7UJnDh3VSbFqdqjHzYAFyAxObnREmOu0c+PyaLdWnYV5Fkz6oAIyjHLLToqh/sOL8xrMq4Udf2CwBlAAAADTE3OTYyMDY5MDkxMjcCAGYBAgBpAAgAagAAAAEMAGwLAAEAAAAgnYMs9i8O2mwvNtDQY3AIPClkxLhGFOEQtZT1ev7OLv8LAAIAAABIOkgDoEsxZ46v87YsHHwIUAiDbEiupZtgdtHhUd2sO4v3zWWfJ7FNxTv0mZQStgxuoIbyuwI0RX9gfVQ1d8e1HzEmUEYB7JChAAA=';

test('decodes a captured MessageCreateEvent', () => {
  const event = decodeStruct(Buffer.from(CAPTURED_EVENT_B64, 'base64'));

  expect(getBinary(event, 100)?.length).toBe(83);
  expect(getString(event, 101)).toBe('1796206909127');
  expect(event.get(102)).toEqual({ type: ThriftType.Bool, value: true });
  expect(event.get(105)).toEqual({ type: ThriftType.Bool, value: false });
  expect(event.get(106)).toEqual({ type: ThriftType.I32, value: 1 });

  const franking = getStruct(event, 108);
  expect(franking).toBeDefined();
  expect(franking && getBinary(franking, 1)?.length).toBe(32);
  expect(franking && getBinary(franking, 2)?.length).toBe(72);
});

test('re-encoding a decoded event reproduces the original bytes', () => {
  const raw = Buffer.from(CAPTURED_EVENT_B64, 'base64');
  const decoded = decodeStruct(raw);
  const reencoded = encodeStruct(decoded);
  expect(Buffer.from(reencoded).equals(raw)).toBe(true);
});
