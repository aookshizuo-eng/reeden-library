import assert from "node:assert/strict";
import {handle} from "../pages/worker-api.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const origin = "https://example.github.io";
const token = "test-token";
const keyBytes = Uint8Array.from({length: 32}, (_, index) => index + 1);
const keyB64 = Buffer.from(keyBytes).toString("base64");
const env = {ALLOWED_ORIGINS: origin, SYNC_WRITE_TOKEN: token, REEDEN_PRIVATE_FORMAT_KEY_B64: keyB64, MAX_UPLOAD_BYTES: "1000000"};
const headers = (extra = {}) => ({Origin: origin, Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...extra});

const image = Uint8Array.from([1, 2, 3, 4, 5, 6]);
const replacement = Uint8Array.from([9, 8]);
// 第二个资源用 .png，用来确认「不是 .img 的资源仍然按新格式改名」。
const cover = Uint8Array.from([7, 7, 7]);
const coverReplacement = Uint8Array.from([6, 6]);
const imageSha = async bytes => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
const oldSha = await imageSha(image);
const newSha = await imageSha(replacement);
const coverOldSha = await imageSha(cover);
const coverNewSha = await imageSha(coverReplacement);
// `.img` 是 Reeden 的固定槽位（theme_bg.img / card_bg.img / bg.img / 000.img），
// 按路径加载，改名会让书架背景、阅读背景和轮播图全部失联；引用里的扩展名
// 也必须跟着保持 .img，不能换成 .webp。
const theme = encoder.encode(JSON.stringify({
  name: "Test",
  light: {backgroundImage: "assets/image.img", backgroundHash: `${oldSha}.img`},
  cover: {path: "assets/cover.png", hash: `${coverOldSha}.png`},
}));
const manifest = {version: 2, payloadKind: "directory", entries: [
  {path: "theme.json", offset: 0, length: theme.length, sha256: await imageSha(theme), customFlag: "kept"},
  {path: "assets/image.img", offset: theme.length, length: image.length, sha256: oldSha},
  {path: "assets/cover.png", offset: theme.length + image.length, length: cover.length, sha256: coverOldSha},
]};
const nonce = crypto.getRandomValues(new Uint8Array(12));
const key = await crypto.subtle.importKey("raw", keyBytes, {name: "AES-GCM"}, false, ["encrypt", "decrypt"]);
const encryptedManifest = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv: nonce}, key, encoder.encode(JSON.stringify(manifest))));
const header = {
  version: 2, resourceType: "themeBundle", payloadType: "directory", containerMode: "reedenPrivate",
  algorithm: "aes-256-gcm-manifest", assetMode: "plain-sequential", manifestNonce: Buffer.from(nonce).toString("base64"),
  manifestLength: encryptedManifest.length, unknownMetadata: {keep: true},
};
const headerBytes = encoder.encode(JSON.stringify(header));
const payloadLength = theme.length + image.length + cover.length;
const raw = new Uint8Array(8 + headerBytes.length + encryptedManifest.length + payloadLength);
raw.set([0x52, 0x45, 0x44, 0x10], 0);
new DataView(raw.buffer).setUint32(4, headerBytes.length, false);
raw.set(headerBytes, 8);
raw.set(encryptedManifest, 8 + headerBytes.length);
raw.set(theme, 8 + headerBytes.length + encryptedManifest.length);
raw.set(image, 8 + headerBytes.length + encryptedManifest.length + theme.length);
raw.set(cover, 8 + headerBytes.length + encryptedManifest.length + theme.length + image.length);
const manifestEnd = 8 + headerBytes.length + encryptedManifest.length;
const imageOffset = manifestEnd + theme.length;
const imageEnd = imageOffset + image.length;
const coverOffset = imageEnd;
const coverEnd = coverOffset + cover.length;
const toBase64 = bytes => Buffer.from(bytes).toString("base64");

const unauthorized = await handle(new Request("https://worker.example/api/private/repack", {method: "POST", headers: {Origin: origin, "Content-Type": "application/json"}, body: JSON.stringify({red_base64: toBase64(raw), replacements: []})}), env);
assert.equal(unauthorized.status, 401);

const response = await handle(new Request("https://worker.example/api/private/repack", {
  method: "POST", headers: headers(), body: JSON.stringify({
    red_base64: toBase64(raw),
    replacements: [
      {offset: imageOffset, end: imageEnd, bytes_base64: toBase64(replacement), old_sha256: oldSha, new_extension: "webp"},
      {offset: coverOffset, end: coverEnd, bytes_base64: toBase64(coverReplacement), old_sha256: coverOldSha, new_extension: "webp"},
    ],
  }),
}), env);
assert.equal(response.status, 200);
const result = await response.json();
assert.equal(result.ok, true);
const output = Buffer.from(result.bytes, "base64");
assert.equal(output.length, result.bytes_length);
assert.deepEqual(output.subarray(0, 4), Buffer.from("RED\x10", "binary"));

const outputHeaderLength = new DataView(output.buffer, output.byteOffset, output.byteLength).getUint32(4, false);
const outputHeader = JSON.parse(decoder.decode(output.subarray(8, 8 + outputHeaderLength)));
const outputNonce = Buffer.from(outputHeader.manifestNonce, "base64");
const outputManifestEnd = 8 + outputHeaderLength + outputHeader.manifestLength;
const outputManifest = JSON.parse(decoder.decode(await crypto.subtle.decrypt({name: "AES-GCM", iv: outputNonce}, key, output.subarray(8 + outputHeaderLength, outputManifestEnd))));
assert.equal(outputManifest.entries[0].customFlag, "kept");
assert.equal(outputManifest.entries[1].sha256, newSha);
assert.equal(outputManifest.entries[1].path, "assets/image.img", ".img 是固定槽位，重封后必须保持原名");
assert.equal(outputManifest.entries[2].path, "assets/cover.webp", "非 .img 资源按新格式改名");
const outputPayload = output.subarray(outputManifestEnd);
assert.deepEqual(Array.from(outputPayload.subarray(outputManifest.entries[1].offset, outputManifest.entries[1].offset + outputManifest.entries[1].length)), Array.from(replacement));
const outputTheme = JSON.parse(decoder.decode(outputPayload.subarray(outputManifest.entries[0].offset, outputManifest.entries[0].offset + outputManifest.entries[0].length)));
assert.equal(outputTheme.light.backgroundImage, "assets/image.img");
assert.equal(outputTheme.light.backgroundHash, `${newSha}.img`, "保名资源的引用扩展名也保持 .img");
assert.equal(outputTheme.cover.path, "assets/cover.webp");
assert.equal(outputTheme.cover.hash, `${coverNewSha}.webp`);

// Prefix-only flow: only the authenticated header + encrypted manifest are
// sent. The browser reassembles the payload from local resource bytes.
const prefix = raw.subarray(0, manifestEnd);
const directoryResponse = await handle(new Request("https://worker.example/api/private/directory", {
  method: "POST", headers: headers(), body: JSON.stringify({prefix_base64: toBase64(prefix)}),
}), env);
assert.equal(directoryResponse.status, 200);
const directory = await directoryResponse.json();
assert.equal(directory.entries.length, 3);
assert.equal(directory.entries[1].path, "assets/image.img");
assert.equal(directory.entries[1].sha256, oldSha);

const sealResponse = await handle(new Request("https://worker.example/api/private/seal", {
  method: "POST", headers: headers(), body: JSON.stringify({
    prefix_base64: toBase64(prefix),
    replacements: [
      {path: "assets/image.img", old_sha256: oldSha, new_sha256: newSha, new_length: replacement.length, new_extension: "webp"},
      {path: "assets/cover.png", old_sha256: coverOldSha, new_sha256: coverNewSha, new_length: coverReplacement.length, new_extension: "webp"},
    ],
    configs: [{path: "theme.json", bytes_base64: toBase64(theme)}],
  }),
}), env);
assert.equal(sealResponse.status, 200);
const seal = await sealResponse.json();
assert.equal(seal.entries.length, 3);
assert.equal(seal.entries[1].path, "assets/image.img");
assert.equal(seal.entries[1].source_path, "assets/image.img");
assert.equal(seal.entries[2].path, "assets/cover.webp");
assert.equal(seal.entries[2].source_path, "assets/cover.png");
const sealedPrefix = Buffer.from(seal.prefix_base64, "base64");
const mappedTheme = Buffer.from(seal.configs[0].bytes_base64, "base64");
const assembled = Buffer.concat([sealedPrefix, mappedTheme, Buffer.from(replacement), Buffer.from(coverReplacement)]);
assert.equal(assembled.length, seal.total_length);
const sealedHeaderLength = new DataView(assembled.buffer, assembled.byteOffset, assembled.byteLength).getUint32(4, false);
const sealedHeader = JSON.parse(decoder.decode(assembled.subarray(8, 8 + sealedHeaderLength)));
const sealedNonce = Buffer.from(sealedHeader.manifestNonce, "base64");
const sealedManifestEnd = 8 + sealedHeaderLength + sealedHeader.manifestLength;
const sealedManifest = JSON.parse(decoder.decode(await crypto.subtle.decrypt({name: "AES-GCM", iv: sealedNonce}, key, assembled.subarray(8 + sealedHeaderLength, sealedManifestEnd))));
assert.equal(sealedManifest.entries[1].sha256, newSha);
assert.equal(sealedManifest.entries[1].length, replacement.length);
assert.equal(sealedManifest.entries[0].sha256, await imageSha(mappedTheme));
assert.deepEqual(Array.from(assembled.subarray(sealedManifestEnd + sealedManifest.entries[1].offset, sealedManifestEnd + sealedManifest.entries[1].offset + replacement.length)), Array.from(replacement));
const assembledTheme = JSON.parse(decoder.decode(mappedTheme));
assert.equal(assembledTheme.light.backgroundImage, "assets/image.img");
assert.equal(assembledTheme.light.backgroundHash, `${newSha}.img`);
assert.equal(assembledTheme.cover.path, "assets/cover.webp");

// 注意：这一条必须不带 Authorization，否则它根本不是「未授权」请求。
const directoryUnauthorized = await handle(new Request("https://worker.example/api/private/directory", {method: "POST", headers: {Origin: origin, "Content-Type": "application/json"}, body: JSON.stringify({prefix_base64: toBase64(prefix)})}), env);
assert.equal(directoryUnauthorized.status, 401);

// 大配置（有的主题 reader_schema/*.json 单文件就 2 MB）在免费版里 JSON.parse 会
// 撞 CPU 上限，改由浏览器映射后以 mapped + sha256 提交；Worker 只登记不改内容。
const mappedThemeBytes = encoder.encode(JSON.stringify({
  name: "Test",
  light: {backgroundImage: "assets/image.img", backgroundHash: `${newSha}.img`},
  cover: {path: "assets/cover.webp", hash: `${coverNewSha}.webp`},
}));
const mappedThemeSha = await imageSha(mappedThemeBytes);
const mappedSealResponse = await handle(new Request("https://worker.example/api/private/seal", {
  method: "POST", headers: headers(), body: JSON.stringify({
    prefix_base64: toBase64(prefix),
    replacements: [
      {path: "assets/image.img", old_sha256: oldSha, new_sha256: newSha, new_length: replacement.length, new_extension: "webp"},
      {path: "assets/cover.png", old_sha256: coverOldSha, new_sha256: coverNewSha, new_length: coverReplacement.length, new_extension: "webp"},
    ],
    configs: [{path: "theme.json", bytes_base64: toBase64(mappedThemeBytes), mapped: true, sha256: mappedThemeSha}],
  }),
}), env);
assert.equal(mappedSealResponse.status, 200);
const mappedSeal = await mappedSealResponse.json();
assert.equal(mappedSeal.configs.length, 0, "已映射的配置不应再回传字节，否则等于白传两遍");
assert.equal(mappedSeal.entries[0].sha256, mappedThemeSha);
assert.equal(mappedSeal.entries[0].length, mappedThemeBytes.length);
assert.equal(mappedSeal.entries[0].config, true);
const mappedPrefix = Buffer.from(mappedSeal.prefix_base64, "base64");
assert.equal(mappedSeal.total_length, mappedPrefix.length + mappedThemeBytes.length + replacement.length + coverReplacement.length);
const mappedHeaderLength = new DataView(mappedPrefix.buffer, mappedPrefix.byteOffset, mappedPrefix.byteLength).getUint32(4, false);
const mappedHeader = JSON.parse(decoder.decode(mappedPrefix.subarray(8, 8 + mappedHeaderLength)));
const mappedManifest = JSON.parse(decoder.decode(await crypto.subtle.decrypt({name: "AES-GCM", iv: Buffer.from(mappedHeader.manifestNonce, "base64")}, key, mappedPrefix.subarray(8 + mappedHeaderLength))));
assert.equal(mappedManifest.entries[0].sha256, mappedThemeSha);
assert.equal(mappedManifest.entries[0].length, mappedThemeBytes.length);

// 回归：43 MB 主题的 reader_schema 单文件映射后仍可能超过 8 MB。字节留在浏览器
// 本地拼包，Worker 只登记 length + sha256，必须能正常重封（不能报「配置资源过大」）。
const hugeConfigSha = "b".repeat(64);
const hugeConfigLength = 12 * 1024 * 1024;
const metaOnlySealResponse = await handle(new Request("https://worker.example/api/private/seal", {
  method: "POST", headers: headers(), body: JSON.stringify({
    prefix_base64: toBase64(prefix),
    replacements: [],
    configs: [{path: "theme.json", mapped: true, sha256: hugeConfigSha, length: hugeConfigLength}],
  }),
}), env);
assert.equal(metaOnlySealResponse.status, 200, "大配置只报元数据时应能重封：" + await metaOnlySealResponse.clone().text());
const metaOnlySeal = await metaOnlySealResponse.json();
assert.equal(metaOnlySeal.entries[0].length, hugeConfigLength, "大配置长度必须按声明长度写入目录");
assert.equal(metaOnlySeal.entries[0].sha256, hugeConfigSha, "大配置 sha256 必须按声明值写入目录");
assert.equal(metaOnlySeal.entries[0].config, true);
assert.equal(metaOnlySeal.configs.length, 0, "元数据形式的大配置不应回传字节");
assert.equal(metaOnlySeal.total_length, Buffer.from(metaOnlySeal.prefix_base64, "base64").length + metaOnlySeal.entries.reduce((sum, entry) => sum + entry.length, 0), "目录总长必须包含声明的大配置长度");

const missingShaSeal = await handle(new Request("https://worker.example/api/private/seal", {
  method: "POST", headers: headers(), body: JSON.stringify({
    prefix_base64: toBase64(prefix),
    replacements: [],
    configs: [{path: "theme.json", mapped: true, length: hugeConfigLength}],
  }),
}), env);
assert.equal(missingShaSeal.status, 422, "元数据形式的大配置必须带 sha256");

const badMapped = await handle(new Request("https://worker.example/api/private/seal", {
  method: "POST", headers: headers(), body: JSON.stringify({
    prefix_base64: toBase64(prefix),
    replacements: [{path: "assets/image.img", old_sha256: oldSha, new_sha256: newSha, new_length: replacement.length, new_extension: "webp"}],
    configs: [{path: "theme.json", bytes_base64: toBase64(mappedTheme), mapped: true, sha256: "nope"}],
  }),
}), env);
assert.equal(badMapped.status, 422);
// 端到端：真实含 12 MB reader_schema 的私有 RED。字节留在浏览器本地，Worker 只登记
// 长度与 sha256，也必须能重封出结构正确的 RED（截图「配置资源过大：…/schema.json」）。
{
  const bigSchema = encoder.encode(JSON.stringify({blocks: Array.from({length: 260000}, (_, i) => ({i, t: `区块-${i}`, w: (i % 97) / 3}))}));
  assert.ok(bigSchema.length > 8 * 1024 * 1024, "夹具 schema 必须超过 8 MB 才能真正复现");
  const smallTheme = encoder.encode(JSON.stringify({name: "Big", light: {backgroundImage: "assets/image.img", backgroundHash: `${oldSha}.img`}}));
  const bigEntries = [
    {path: "theme.json", offset: 0, length: smallTheme.length, sha256: await imageSha(smallTheme)},
    {path: "reader_schema/01a1c868-4c18-7e33-bd98-5c646b77b686/schema.json", offset: smallTheme.length, length: bigSchema.length, sha256: await imageSha(bigSchema)},
    {path: "assets/image.img", offset: smallTheme.length + bigSchema.length, length: image.length, sha256: oldSha},
  ];
  const bigNonce = crypto.getRandomValues(new Uint8Array(12));
  const bigManifestBytes = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv: bigNonce}, key, encoder.encode(JSON.stringify({version: 2, payloadKind: "directory", entries: bigEntries}))));
  const bigHeaderBytes = encoder.encode(JSON.stringify({...header, manifestNonce: Buffer.from(bigNonce).toString("base64"), manifestLength: bigManifestBytes.length}));
  const bigPrefixLength = 8 + bigHeaderBytes.length + bigManifestBytes.length;
  const bigRaw = new Uint8Array(bigPrefixLength + smallTheme.length + bigSchema.length + image.length);
  bigRaw.set([0x52, 0x45, 0x44, 0x10], 0);
  new DataView(bigRaw.buffer).setUint32(4, bigHeaderBytes.length, false);
  bigRaw.set(bigHeaderBytes, 8);
  bigRaw.set(bigManifestBytes, 8 + bigHeaderBytes.length);
  bigRaw.set(smallTheme, bigPrefixLength);
  bigRaw.set(bigSchema, bigPrefixLength + smallTheme.length);
  bigRaw.set(image, bigPrefixLength + smallTheme.length + bigSchema.length);
  const bigPrefix = bigRaw.subarray(0, bigPrefixLength);

  const bigDirectoryResponse = await handle(new Request("https://worker.example/api/private/directory", {method: "POST", headers: headers(), body: JSON.stringify({prefix_base64: toBase64(bigPrefix)})}), env);
  assert.equal(bigDirectoryResponse.status, 200, "12 MB schema 主题读目录失败：" + await bigDirectoryResponse.clone().text());
  assert.equal((await bigDirectoryResponse.json()).entries.length, 3);

  const bigSealResponse = await handle(new Request("https://worker.example/api/private/seal", {
    method: "POST", headers: headers(), body: JSON.stringify({
      prefix_base64: toBase64(bigPrefix),
      replacements: [{path: "assets/image.img", old_sha256: oldSha, new_sha256: newSha, new_length: replacement.length, new_extension: "webp"}],
      configs: [
        {path: "theme.json", bytes_base64: toBase64(smallTheme)},
        {path: "reader_schema/01a1c868-4c18-7e33-bd98-5c646b77b686/schema.json", mapped: true, sha256: await imageSha(bigSchema), length: bigSchema.length},
      ],
    }),
  }), env);
  assert.equal(bigSealResponse.status, 200, "8 MB 以上的配置仍必须能重封：" + await bigSealResponse.clone().text());
  const bigSeal = await bigSealResponse.json();
  const schemaEntry = bigSeal.entries.find(entry => entry.source_path.startsWith("reader_schema/"));
  assert.equal(schemaEntry.length, bigSchema.length, "大 schema 长度必须原样写入目录");
  assert.equal(schemaEntry.sha256, await imageSha(bigSchema), "大 schema 哈希必须原样写入目录");
  assert.equal(schemaEntry.config, true, "大 schema 必须标记为配置资源");
  // 与浏览器一致的本地拼包：主题配置用 Worker 回传的映射结果，大 schema 直接用本地字节。
  const mappedBigTheme = Buffer.from(bigSeal.configs[0].bytes_base64, "base64");
  const assembledBig = Buffer.concat([Buffer.from(bigSeal.prefix_base64, "base64"), mappedBigTheme, Buffer.from(bigSchema), Buffer.from(replacement)]);
  assert.equal(assembledBig.length, bigSeal.total_length, "本地拼包长度必须与 Worker 给出的目录总长一致");
  const bigHeaderLength = new DataView(assembledBig.buffer, assembledBig.byteOffset, assembledBig.byteLength).getUint32(4, false);
  const sealedBigHeader = JSON.parse(decoder.decode(assembledBig.subarray(8, 8 + bigHeaderLength)));
  const sealedBigManifest = JSON.parse(decoder.decode(await crypto.subtle.decrypt({name: "AES-GCM", iv: Buffer.from(sealedBigHeader.manifestNonce, "base64")}, key, assembledBig.subarray(8 + bigHeaderLength, 8 + bigHeaderLength + sealedBigHeader.manifestLength))));
  const sealedSchema = sealedBigManifest.entries.find(entry => entry.path.startsWith("reader_schema/"));
  assert.equal(sealedSchema.length, bigSchema.length);
  assert.equal(sealedSchema.sha256, await imageSha(bigSchema));
  const schemaStart = 8 + bigHeaderLength + sealedBigHeader.manifestLength + sealedSchema.offset;
  assert.deepEqual(Array.from(assembledBig.subarray(schemaStart, schemaStart + 32)), Array.from(bigSchema.subarray(0, 32)), "大 schema 必须原样落在重封后的位置");
  assert.equal(Buffer.from(mappedBigTheme).toString(), JSON.stringify({name: "Big", light: {backgroundImage: "assets/image.img", backgroundHash: `${newSha}.img`}}), "小配置仍需按替换规则改写引用");
}

// 回归：公开头不认识的新变体（资源区也加密，manifestLength 约等于整包长度）
// 以前先撞 1 MB 长度上限，目录接口回 413「加密目录前缀过长」，浏览器把它当硬
// 失败写进卡片，主题连原包都进不了库。现在必须先认头再判长度：回 422，
// 浏览器据此保留原包入库。
{
  const variantNonce = crypto.getRandomValues(new Uint8Array(12));
  const variantHeaderBytes = encoder.encode(JSON.stringify({
    version: 2, resourceType: "themeBundle", payloadType: "directory-encrypted", containerMode: "reedenPrivate",
    algorithm: "aes-256-gcm-manifest", assetMode: "aes-sequential",
    manifestNonce: Buffer.from(variantNonce).toString("base64"), manifestLength: 1.5 * 1024 * 1024,
  }));
  const variantPrefix = new Uint8Array(8 + variantHeaderBytes.length + Math.round(1.5 * 1024 * 1024));
  variantPrefix.set([0x52, 0x45, 0x44, 0x10], 0);
  new DataView(variantPrefix.buffer).setUint32(4, variantHeaderBytes.length, false);
  variantPrefix.set(variantHeaderBytes, 8);
  const variantResponse = await handle(new Request("https://worker.example/api/private/directory", {method: "POST", headers: headers(), body: JSON.stringify({prefix_base64: toBase64(variantPrefix)})}), env);
  const variantBody = await variantResponse.json();
  assert.equal(variantResponse.status, 422, `不支持的变体必须是 422（浏览器保留原包），实际 ${variantResponse.status}：${JSON.stringify(variantBody)}`);
  assert.match(variantBody.error, /尚未支持重封/);

  // 支持的头 + 超长目录：这才是真正该回 413 的情况，且文案要说清是「上限」，
  // 不是「解析失败」。浏览器收到 413 会保留原包，不再整张卡片报错。
  const oversizeHeaderBytes = encoder.encode(JSON.stringify({
    ...header, manifestNonce: Buffer.from(variantNonce).toString("base64"), manifestLength: 1.4 * 1024 * 1024,
  }));
  const oversizePrefix = new Uint8Array(8 + oversizeHeaderBytes.length + Math.round(1.4 * 1024 * 1024));
  oversizePrefix.set([0x52, 0x45, 0x44, 0x10], 0);
  new DataView(oversizePrefix.buffer).setUint32(4, oversizeHeaderBytes.length, false);
  oversizePrefix.set(oversizeHeaderBytes, 8);
  const oversizeResponse = await handle(new Request("https://worker.example/api/private/directory", {method: "POST", headers: headers(), body: JSON.stringify({prefix_base64: toBase64(oversizePrefix)})}), env);
  const oversizeBody = await oversizeResponse.json();
  assert.equal(oversizeResponse.status, 413);
  assert.match(oversizeBody.error, /1 MB 上限/);
}

console.log("private repack worker tests passed");
