import zlib from "node:zlib";

export interface ZipEntry {
  /** Path in the archive: forward slashes, relative, no `.` or `..` segments. */
  path: string;
  data: string | Uint8Array;
}

/** The DOS date and time ZIP records (local time, two-second steps, 1980 to 2107). */
function dosDateTime(date: Date): { time: number; day: number } {
  const valid = Number.isNaN(date.getTime()) ? new Date() : date;
  const year = Math.min(2107, Math.max(1980, valid.getFullYear()));
  const clamped = year !== valid.getFullYear();
  const [month, dayOfMonth, hours, minutes, seconds] = clamped
    ? year === 1980
      ? [1, 1, 0, 0, 0]
      : [12, 31, 23, 59, 58]
    : [valid.getMonth() + 1, valid.getDate(), valid.getHours(), valid.getMinutes(), valid.getSeconds()];
  return { time: (hours << 11) | (minutes << 5) | Math.floor(seconds / 2), day: ((year - 1980) << 9) | (month << 5) | dayOfMonth };
}

function isSafeEntryPath(entry: string): boolean {
  return Boolean(entry) && !/^[\\/]|^[a-z]:|\\/i.test(entry) && entry.split("/").every((part) => part && part !== "." && part !== "..");
}

/**
 * A .zip archive of the entries, each deflated (or stored when deflating does not make it smaller) and dated `date`.
 * Names are UTF-8. Meant for small archives: no ZIP64, so under 65,535 entries and 4 GiB.
 */
export function createZip(entries: readonly ZipEntry[], date: Date = new Date()): Buffer {
  if (entries.length >= 0xffff) throw new Error("Too many files for a zip archive");
  const { time, day } = dosDateTime(date);
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  const names = new Set<string>();
  let offset = 0;
  for (const entry of entries) {
    if (!isSafeEntryPath(entry.path)) throw new Error(`Not a relative path for a zip archive: ${entry.path}`);
    if (names.has(entry.path)) throw new Error(`Two files with one path in a zip archive: ${entry.path}`);
    names.add(entry.path);
    const name = Buffer.from(entry.path, "utf8");
    const data = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : Buffer.from(entry.data);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed to extract: 2.0
    local.writeUInt16LE(0x0800, 6); // the name is UTF-8
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // made by: MS-DOS attributes, version 2.0 (regular files on every system)
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(stored ? 0 : 8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    offset += local.length + name.length + body.length;
    if (offset > 0xffffffff) throw new Error("Too large for a zip archive");
  }
  const centralDirectory = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralDirectory, end]);
}
