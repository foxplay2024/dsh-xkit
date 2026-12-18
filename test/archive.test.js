import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import { crc32, extractUvFromTarGz, extractUvFromZip } from "../lib/archive.js";

function tarEntry(name, data, type = "0") {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write("0000755\0", 100, 8);
  header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12);
  header.write("00000000000\0", 136, 12);
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1);
  header.write("ustar\0", 257, 6);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  const body = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(body);
  return Buffer.concat([header, body]);
}

function makeTarGz(entries) {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

test("tar.gz 正常提取 uv/uvx", () => {
  const buf = makeTarGz([
    tarEntry("uv-aarch64-apple-darwin/uv", Buffer.from("UVBIN")),
    tarEntry("uv-aarch64-apple-darwin/uvx", Buffer.from("UVXBIN")),
    tarEntry("uv-aarch64-apple-darwin/README", Buffer.from("hi")),
  ]);
  const out = extractUvFromTarGz(buf);
  assert.equal(out.uv.toString(), "UVBIN");
  assert.equal(out.uvx.toString(), "UVXBIN");
});

test("tar.gz 路径穿越整包拒绝", () => {
  const buf = makeTarGz([
    tarEntry("../evil", Buffer.from("x")),
    tarEntry("uv-x86_64-unknown-linux-gnu/uv", Buffer.from("UVBIN")),
  ]);
  assert.throws(() => extractUvFromTarGz(buf), /路径穿越/);
});

test("tar.gz 绝对路径与链接条目拒绝", () => {
  assert.throws(() => extractUvFromTarGz(makeTarGz([
    tarEntry("/etc/cron.d/evil", Buffer.from("x")),
  ])), /绝对路径/);
  assert.throws(() => extractUvFromTarGz(makeTarGz([
    tarEntry("uv-x/uv", Buffer.from(""), "2"),
  ])), /链接条目/);
});

test("tar.gz 没有 uv 条目报错", () => {
  assert.throws(() => extractUvFromTarGz(makeTarGz([
    tarEntry("something/else", Buffer.from("x")),
  ])), /没有找到 uv/);
});

function zipEntry(name, data, { method = 8, externalAttrs = 0o100755 << 16 } = {}) {
  const nameBuf = Buffer.from(name);
  const comp = method === 8 ? deflateRawSync(data) : data;
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(comp.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(externalAttrs >>> 0, 38);
  return { local: Buffer.concat([local, nameBuf, comp]), central: Buffer.concat([central, nameBuf]), compSize: comp.length };
}

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const { local, central } = zipEntry(entry.name, entry.data, entry.opts);
    const c = Buffer.from(central);
    c.writeUInt32LE(offset, 42);
    locals.push(local);
    centrals.push(c);
    offset += local.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

test("wheel zip 正常提取 scripts/uv", () => {
  const buf = makeZip([
    { name: "uv-0.14.0.data/scripts/uv", data: Buffer.from("UVBIN") },
    { name: "uv-0.14.0.data/scripts/uvx", data: Buffer.from("UVXBIN") },
    { name: "uv/__init__.py", data: Buffer.from("") },
  ]);
  const out = extractUvFromZip(buf);
  assert.equal(out.uv.toString(), "UVBIN");
  assert.equal(out.uvx.toString(), "UVXBIN");
});

test("zip 路径穿越与符号链接拒绝", () => {
  assert.throws(() => extractUvFromZip(makeZip([
    { name: "../../evil", data: Buffer.from("x") },
    { name: "uv-0.14.0.data/scripts/uv", data: Buffer.from("UVBIN") },
  ])), /路径穿越/);
  assert.throws(() => extractUvFromZip(makeZip([
    { name: "uv-0.14.0.data/scripts/uv", data: Buffer.from("link"), opts: { externalAttrs: 0o120777 << 16 } },
  ])), /符号链接/);
});

test("zip CRC 不符拒绝", () => {
  const buf = makeZip([{ name: "uv-0.14.0.data/scripts/uv", data: Buffer.from("UVBIN") }]);
  const corrupted = Buffer.from(buf);
  corrupted[56] ^= 0xff; // 改本地数据区
  assert.throws(() => extractUvFromZip(corrupted), /CRC|解压失败|大小不符/);
});
