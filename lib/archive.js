// 零依赖安全解压：只从已通过 SHA256 校验的 uv 压缩包里取 uv/uvx 两个
// 精确条目。不可信压缩包防线：
// - 任何条目路径含绝对路径 / `..` / 反斜杠 / 空段穿越 → 整包拒绝
// - tar 链接条目（symlink/hardlink）、zip 符号链接条目 → 整包拒绝
// - 只提取白名单精确条目，其余条目只校验不落盘
// - 单文件与总量上限，zip 校验 CRC32
import { gunzipSync, inflateRawSync } from "node:zlib";

const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 192 * 1024 * 1024;

export class ArchiveError extends Error {
  constructor(message) { super(message); this.name = "ArchiveError"; }
}

function checkEntryName(name) {
  if (!name || name.includes("\0")) throw new ArchiveError(`压缩包条目名不合法: ${JSON.stringify(name)}`);
  if (name.includes("\\")) throw new ArchiveError(`压缩包条目含反斜杠，拒绝: ${name}`);
  if (name.startsWith("/")) throw new ArchiveError(`压缩包条目是绝对路径，拒绝: ${name}`);
  const parts = name.split("/");
  for (const part of parts) {
    if (part === "..") throw new ArchiveError(`压缩包条目含路径穿越，拒绝: ${name}`);
  }
  return parts.filter((p) => p !== "" && p !== ".");
}

// 目标条目判定：release tar.gz 里是 uv-<triple>/uv、uv-<triple>/uvx；
// Windows release zip 里是根目录 uv.exe/uvx.exe/uvw.exe；
// wheel 里是 uv-<ver>.data/scripts/uv(.exe)、.../uvx(.exe)。
// 只认这几种精确形状，返回落盘文件名（Windows 保留 .exe）。
const UV_BINARIES = new Set(["uv", "uvx", "uv.exe", "uvx.exe", "uvw.exe"]);
function targetName(parts) {
  const base = parts[parts.length - 1];
  if (!UV_BINARIES.has(base)) return null;
  if (parts.length === 1) return base;
  if (parts.length === 2 && /^uv-[A-Za-z0-9_.-]+$/.test(parts[0])) return base;
  if (parts.length === 3 && /^uv-[^/]+\.data$/.test(parts[0]) && parts[1] === "scripts") return base;
  return null;
}

function collect(found, name, data) {
  if (data.length > MAX_ENTRY_BYTES) throw new ArchiveError(`条目 ${name} 超过大小上限`);
  if (found[name]) throw new ArchiveError(`压缩包里 ${name} 出现多次，拒绝`);
  found[name] = data;
}

function finish(found) {
  if (!found.uv && !found["uv.exe"]) throw new ArchiveError("压缩包里没有找到 uv 二进制条目");
  const total = Object.values(found).reduce((n, b) => n + b.length, 0);
  if (total > MAX_TOTAL_BYTES) throw new ArchiveError("解压总量超过上限");
  return found; // { uv|uv.exe: Buffer, uvx|uvx.exe|uvw.exe?: Buffer }
}

// ---- tar.gz ----
export function extractUvFromTarGz(buffer) {
  let tar;
  try {
    tar = gunzipSync(buffer, { maxOutputLength: MAX_TOTAL_BYTES });
  } catch (err) {
    throw new ArchiveError(`tar.gz 解压失败: ${err.message}`);
  }
  const found = {};
  let offset = 0;
  let longName = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break; // 结束块
    const readStr = (start, len) => header.subarray(start, start + len).toString("utf8").replace(/\0.*$/, "");
    const name = readStr(0, 100);
    const prefix = readStr(345, 155);
    const sizeText = readStr(124, 12).trim();
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    if (!Number.isFinite(size) || size < 0 || size > MAX_TOTAL_BYTES) {
      throw new ArchiveError(`tar 条目大小不合法: ${name}`);
    }
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    if (data.length < size) throw new ArchiveError("tar 包被截断");
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (type === "L") { longName = data.toString("utf8").replace(/\0.*$/, ""); continue; } // GNU longname
    if (type === "x" || type === "g") continue; // pax 扩展头，不取路径
    const fullName = longName || (prefix ? `${prefix}/${name}` : name);
    longName = null;
    if (type === "1" || type === "2") {
      throw new ArchiveError(`tar 含链接条目，拒绝整包: ${fullName}`);
    }
    const parts = checkEntryName(fullName);
    if (type !== "0" && type !== "\0" && type !== "5") continue; // 只处理普通文件/目录
    if (type === "5") continue;
    const target = targetName(parts);
    if (target) collect(found, target, Buffer.from(data));
  }
  return finish(found);
}

// ---- zip (wheel) ----
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function extractUvFromZip(buffer) {
  // 找 End Of Central Directory
  let eocd = -1;
  const minPos = Math.max(0, buffer.length - 22 - 65536);
  for (let i = buffer.length - 22; i >= minPos; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ArchiveError("zip 找不到中央目录（文件损坏或不是 zip）");
  const entryCount = buffer.readUInt16LE(eocd + 10);
  let pos = buffer.readUInt32LE(eocd + 16);
  const found = {};
  for (let n = 0; n < entryCount; n++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new ArchiveError("zip 中央目录损坏");
    }
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const crc = buffer.readUInt32LE(pos + 16);
    const compSize = buffer.readUInt32LE(pos + 20);
    const rawSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const externalAttrs = buffer.readUInt32LE(pos + 38);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    const parts = checkEntryName(name);
    const unixMode = externalAttrs >>> 16;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new ArchiveError(`zip 含符号链接条目，拒绝整包: ${name}`);
    }
    if (name.endsWith("/")) continue;
    const target = targetName(parts);
    if (!target) continue;
    if (flags & 0x1) throw new ArchiveError(`zip 条目被加密，拒绝: ${name}`);
    if (rawSize > MAX_ENTRY_BYTES) throw new ArchiveError(`条目 ${name} 超过大小上限`);
    // 本地头
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new ArchiveError(`zip 本地头损坏: ${name}`);
    }
    const lNameLen = buffer.readUInt16LE(localOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = buffer.subarray(dataStart, dataStart + compSize);
    if (comp.length < compSize) throw new ArchiveError("zip 包被截断");
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) {
      try { data = inflateRawSync(comp, { maxOutputLength: MAX_ENTRY_BYTES }); }
      catch (err) { throw new ArchiveError(`zip 条目解压失败 ${name}: ${err.message}`); }
    } else throw new ArchiveError(`zip 压缩方法不支持 (${method}): ${name}`);
    if (data.length !== rawSize) throw new ArchiveError(`zip 条目大小不符: ${name}`);
    if (crc32(data) !== crc) throw new ArchiveError(`zip 条目 CRC 不符: ${name}`);
    collect(found, target, data);
  }
  return finish(found);
}

export function extractUv(buffer, kind) {
  if (kind === "tar.gz") return extractUvFromTarGz(buffer);
  if (kind === "wheel" || kind === "zip") return extractUvFromZip(buffer);
  throw new ArchiveError(`未知压缩包类型: ${kind}`);
}
