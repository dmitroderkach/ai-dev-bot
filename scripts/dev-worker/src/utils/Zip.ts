import { crc32, deflateRawSync } from 'node:zlib';

/** One file of an archive. */
export interface ZipEntry {
  /** Its path with `/`. */
  name: string;
  content: Uint8Array;
  executable?: boolean;
}

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const LOCAL_SIZE = 30;
const CENTRAL_SIZE = 46;
const END_SIZE = 22;
const VERSION = 20;
/** Made on Unix (the high byte), so an archiver applies the file modes below. */
const MADE_BY_UNIX = 0x0314;
const UTF8_NAMES = 0x0800;
const DEFLATE = 8;
/** 1980-01-01: ZIP's first date; the files' own times are not kept. */
const DOS_DATE = 0x0021;
const FILE_MODE = 0o100644;
const EXECUTABLE_MODE = 0o100755;
const MODE_SHIFT = 0x10000;

/**
 * A ZIP archive (deflate, UTF-8 names), which phones open without an extra app. No ZIP64: for files that fit a chat
 * message (tens of MB, fewer than 65,535 files).
 */
export function zip(entries: ZipEntry[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, content, executable } of entries) {
    const path = Buffer.from(name);
    const data = deflateRawSync(content);
    // Shared by both headers: version, flags, method, time, date, CRC, sizes, name length, extra length
    const common = Buffer.alloc(LOCAL_SIZE - Uint32Array.BYTES_PER_ELEMENT);
    let at = common.writeUInt16LE(VERSION, 0);
    at = common.writeUInt16LE(UTF8_NAMES, at);
    at = common.writeUInt16LE(DEFLATE, at);
    at = common.writeUInt16LE(0, at);
    at = common.writeUInt16LE(DOS_DATE, at);
    at = common.writeUInt32LE(crc32(content), at);
    at = common.writeUInt32LE(data.length, at);
    at = common.writeUInt32LE(content.length, at);
    at = common.writeUInt16LE(path.length, at);
    common.writeUInt16LE(0, at);
    const local = Buffer.alloc(Uint32Array.BYTES_PER_ELEMENT);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    parts.push(local, common, path, data);
    const head = Buffer.alloc(CENTRAL_SIZE - common.length);
    head.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    head.writeUInt16LE(MADE_BY_UNIX, Uint32Array.BYTES_PER_ELEMENT);
    const tail = head.subarray(Uint32Array.BYTES_PER_ELEMENT + Uint16Array.BYTES_PER_ELEMENT);
    // After the common part: comment length, disk, internal attributes, external attributes, offset
    let place = Uint16Array.BYTES_PER_ELEMENT * 3;
    place = tail.writeUInt32LE((executable ? EXECUTABLE_MODE : FILE_MODE) * MODE_SHIFT, place);
    tail.writeUInt32LE(offset, place);
    central.push(
      head.subarray(0, Uint32Array.BYTES_PER_ELEMENT + Uint16Array.BYTES_PER_ELEMENT),
      common,
      tail,
      path
    );
    offset += LOCAL_SIZE + path.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(END_SIZE);
  end.writeUInt32LE(END_SIGNATURE, 0);
  let at = Uint32Array.BYTES_PER_ELEMENT * 2;
  at = end.writeUInt16LE(entries.length, at);
  at = end.writeUInt16LE(entries.length, at);
  at = end.writeUInt32LE(directory.length, at);
  end.writeUInt32LE(offset, at);
  return Buffer.concat([...parts, directory, end]);
}
