// 小端字节读取，和十六进制互转。协议里的多字节数一律小端序（duck-onboard docs/protocol.md）。

export class Reader {
  private readonly view: DataView;

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get length(): number {
    return this.bytes.length;
  }

  u8(o: number): number { return this.view.getUint8(o); }
  i8(o: number): number { return this.view.getInt8(o); }
  u16(o: number): number { return this.view.getUint16(o, true); }
  i16(o: number): number { return this.view.getInt16(o, true); }
  u32(o: number): number { return this.view.getUint32(o, true); }
  f32(o: number): number { return this.view.getFloat32(o, true); }

  many(kind: 'u8' | 'i8' | 'u16' | 'i16' | 'u32' | 'f32', offset: number, count: number): number[] {
    const size = kind === 'u8' || kind === 'i8' ? 1 : kind === 'u16' || kind === 'i16' ? 2 : 4;
    return Array.from({ length: count }, (_, i) => this[kind](offset + size * i));
  }
}

export function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const hex8 = (v: number): string => (v >>> 0).toString(16).padStart(8, '0');

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
