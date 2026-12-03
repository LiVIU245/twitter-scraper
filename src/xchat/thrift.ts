/**
 * Minimal Apache Thrift binary protocol reader/writer, covering the subset of
 * types used by XChat message events. Field ids are preserved so structures
 * can be handled without a generated schema.
 */

export const enum ThriftType {
  Stop = 0,
  Bool = 2,
  Byte = 3,
  I16 = 6,
  I32 = 8,
  I64 = 10,
  String = 11,
  Struct = 12,
  Map = 13,
  Set = 14,
  List = 15,
}

export type ThriftValue =
  | { type: ThriftType.Bool; value: boolean }
  | { type: ThriftType.Byte | ThriftType.I16 | ThriftType.I32; value: number }
  | { type: ThriftType.I64; value: bigint }
  | { type: ThriftType.String; value: Uint8Array }
  | { type: ThriftType.Struct; value: ThriftStruct }
  | {
      type: ThriftType.List | ThriftType.Set;
      value: { elementType: ThriftType; elements: ThriftValue[] };
    }
  | {
      type: ThriftType.Map;
      value: {
        keyType: ThriftType;
        valueType: ThriftType;
        entries: Array<[ThriftValue, ThriftValue]>;
      };
    };

export type ThriftStruct = Map<number, ThriftValue>;

export class ThriftError extends Error {}

class Reader {
  private offset = 0;

  constructor(private readonly buf: Uint8Array) {}

  get position(): number {
    return this.offset;
  }

  byte(): number {
    if (this.offset >= this.buf.length) {
      throw new ThriftError('Unexpected end of Thrift data');
    }
    return this.buf[this.offset++];
  }

  bytes(length: number): Uint8Array {
    if (this.offset + length > this.buf.length) {
      throw new ThriftError('Unexpected end of Thrift data');
    }
    const out = this.buf.subarray(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }

  i16(): number {
    const b = this.bytes(2);
    return (b[0] << 8) | b[1];
  }

  i32(): number {
    const b = this.bytes(4);
    return (((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0) | 0;
  }

  i64(): bigint {
    const b = this.bytes(8);
    let v = 0n;
    for (const byte of b) {
      v = (v << 8n) | BigInt(byte);
    }
    return BigInt.asIntN(64, v);
  }

  value(type: ThriftType): ThriftValue {
    switch (type) {
      case ThriftType.Bool:
        return { type, value: this.byte() !== 0 };
      case ThriftType.Byte:
        return { type, value: this.byte() };
      case ThriftType.I16:
        return { type, value: this.i16() };
      case ThriftType.I32:
        return { type, value: this.i32() };
      case ThriftType.I64:
        return { type, value: this.i64() };
      case ThriftType.String:
        return { type, value: this.bytes(this.i32()) };
      case ThriftType.Struct:
        return { type, value: this.struct() };
      case ThriftType.List:
      case ThriftType.Set: {
        const elementType = this.byte() as ThriftType;
        const count = this.i32();
        const elements: ThriftValue[] = [];
        for (let i = 0; i < count; i++) {
          elements.push(this.value(elementType));
        }
        return { type, value: { elementType, elements } };
      }
      case ThriftType.Map: {
        const keyType = this.byte() as ThriftType;
        const valueType = this.byte() as ThriftType;
        const count = this.i32();
        const entries: Array<[ThriftValue, ThriftValue]> = [];
        for (let i = 0; i < count; i++) {
          entries.push([this.value(keyType), this.value(valueType)]);
        }
        return { type, value: { keyType, valueType, entries } };
      }
      default:
        throw new ThriftError(`Unsupported Thrift type ${type}`);
    }
  }

  struct(): ThriftStruct {
    const out: ThriftStruct = new Map();
    for (;;) {
      const type = this.byte() as ThriftType;
      if (type === ThriftType.Stop) {
        return out;
      }
      const id = this.i16();
      out.set(id, this.value(type));
    }
  }
}

/** Decodes a single Thrift struct from binary data. */
export function decodeStruct(buf: Uint8Array): ThriftStruct {
  return new Reader(buf).struct();
}

class Writer {
  private chunks: Uint8Array[] = [];

  private push(...values: number[]): void {
    this.chunks.push(new Uint8Array(values));
  }

  byte(v: number): void {
    this.push(v & 0xff);
  }

  bytes(v: Uint8Array): void {
    this.chunks.push(v);
  }

  i16(v: number): void {
    this.push((v >> 8) & 0xff, v & 0xff);
  }

  i32(v: number): void {
    this.push((v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
  }

  i64(v: bigint): void {
    const u = BigInt.asUintN(64, v);
    for (let shift = 56n; shift >= 0n; shift -= 8n) {
      this.push(Number((u >> shift) & 0xffn));
    }
  }

  value(v: ThriftValue): void {
    switch (v.type) {
      case ThriftType.Bool:
        this.byte(v.value ? 1 : 0);
        return;
      case ThriftType.Byte:
        this.byte(v.value);
        return;
      case ThriftType.I16:
        this.i16(v.value);
        return;
      case ThriftType.I32:
        this.i32(v.value);
        return;
      case ThriftType.I64:
        this.i64(v.value);
        return;
      case ThriftType.String:
        this.i32(v.value.length);
        this.bytes(v.value);
        return;
      case ThriftType.Struct:
        this.struct(v.value);
        return;
      case ThriftType.List:
      case ThriftType.Set:
        this.byte(v.value.elementType);
        this.i32(v.value.elements.length);
        for (const element of v.value.elements) {
          this.value(element);
        }
        return;
      case ThriftType.Map:
        this.byte(v.value.keyType);
        this.byte(v.value.valueType);
        this.i32(v.value.entries.length);
        for (const [key, val] of v.value.entries) {
          this.value(key);
          this.value(val);
        }
        return;
    }
  }

  struct(s: ThriftStruct): void {
    for (const [id, v] of s) {
      this.byte(v.type);
      this.i16(id);
      this.value(v);
    }
    this.byte(ThriftType.Stop);
  }

  concat(): Uint8Array {
    const length = this.chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(length);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

/** Encodes a Thrift struct into binary data. */
export function encodeStruct(s: ThriftStruct): Uint8Array {
  const writer = new Writer();
  writer.struct(s);
  return writer.concat();
}

// Convenience constructors, matching the shapes used by XChat events.

export function tBool(value: boolean): ThriftValue {
  return { type: ThriftType.Bool, value };
}

export function tI32(value: number): ThriftValue {
  return { type: ThriftType.I32, value };
}

export function tI64(value: bigint): ThriftValue {
  return { type: ThriftType.I64, value };
}

export function tBinary(value: Uint8Array): ThriftValue {
  return { type: ThriftType.String, value };
}

export function tString(value: string): ThriftValue {
  return { type: ThriftType.String, value: new TextEncoder().encode(value) };
}

export function tStruct(value: ThriftStruct): ThriftValue {
  return { type: ThriftType.Struct, value };
}

export function tList(
  elementType: ThriftType,
  elements: ThriftValue[] = [],
): ThriftValue {
  return { type: ThriftType.List, value: { elementType, elements } };
}

// Convenience accessors.

export function getField(s: ThriftStruct, id: number): ThriftValue | undefined {
  return s.get(id);
}

export function getString(s: ThriftStruct, id: number): string | undefined {
  const f = s.get(id);
  if (f?.type === ThriftType.String) {
    return new TextDecoder().decode(f.value);
  }
  return undefined;
}

export function getBinary(s: ThriftStruct, id: number): Uint8Array | undefined {
  const f = s.get(id);
  return f?.type === ThriftType.String ? f.value : undefined;
}

export function getStruct(
  s: ThriftStruct,
  id: number,
): ThriftStruct | undefined {
  const f = s.get(id);
  return f?.type === ThriftType.Struct ? f.value : undefined;
}

export function getList(
  s: ThriftStruct,
  id: number,
): { elementType: ThriftType; elements: ThriftValue[] } | undefined {
  const f = s.get(id);
  return f?.type === ThriftType.List || f?.type === ThriftType.Set
    ? f.value
    : undefined;
}

export function getI32(s: ThriftStruct, id: number): number | undefined {
  const f = s.get(id);
  return f?.type === ThriftType.I32 ? f.value : undefined;
}

export function getI64(s: ThriftStruct, id: number): bigint | undefined {
  const f = s.get(id);
  return f?.type === ThriftType.I64 ? f.value : undefined;
}
