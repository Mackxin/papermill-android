/**
 * 工作台增强工具：题库体检统计、批量导出 ZIP、文本下载。
 *
 * 这里坚持零依赖：ZIP 只写「不压缩」条目（store），因为 PDF 本身就是 JPEG 流，
 * 再压一遍几乎没有收益，反而要再引一个库。试卷体积通常在几 MB，打包够用。
 */

import { buildPdfBlob } from './export.js';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function set16(view, offset, value) {
  view.setUint16(offset, value & 0xffff, true);
}

function set32(view, offset, value) {
  view.setUint32(offset, value >>> 0, true);
}

/**
 * 打一个 store 模式的 ZIP。
 * @param {Array<{name:string,data:Blob|Uint8Array|ArrayBuffer|string}>} files
 */
export async function zipStore(files) {
  const enc = new TextEncoder();
  const prepared = [];
  for (const f of files) {
    let bytes;
    if (typeof f.data === 'string') bytes = enc.encode(f.data);
    else if (f.data instanceof Blob) bytes = new Uint8Array(await f.data.arrayBuffer());
    else if (f.data instanceof ArrayBuffer) bytes = new Uint8Array(f.data);
    else bytes = f.data;
    const name = enc.encode(f.name.replace(/^\/+/, ''));
    prepared.push({ name, bytes, crc: crc32(bytes) });
  }

  const locals = [];
  const centrals = [];
  let offset = 0;
  prepared.forEach((f) => {
    const local = new Uint8Array(30 + f.name.length);
    const lv = new DataView(local.buffer);
    set32(lv, 0, 0x04034b50);
    set16(lv, 4, 20);          // 解压所需版本
    set16(lv, 6, 0x0800);      // UTF-8 文件名
    set16(lv, 8, 0);           // store
    set16(lv, 10, 0); set16(lv, 12, 0); // 时间/日期写 0，构建可复现
    set32(lv, 14, f.crc);
    set32(lv, 18, f.bytes.length);
    set32(lv, 22, f.bytes.length);
    set16(lv, 26, f.name.length);
    set16(lv, 28, 0);
    local.set(f.name, 30);
    locals.push(local, f.bytes);

    const central = new Uint8Array(46 + f.name.length);
    const cv = new DataView(central.buffer);
    set32(cv, 0, 0x02014b50);
    set16(cv, 4, 20); set16(cv, 6, 20);
    set16(cv, 8, 0x0800); set16(cv, 10, 0);
    set16(cv, 12, 0); set16(cv, 14, 0);
    set32(cv, 16, f.crc);
    set32(cv, 20, f.bytes.length); set32(cv, 24, f.bytes.length);
    set16(cv, 28, f.name.length);
    set16(cv, 30, 0); set16(cv, 32, 0);
    set16(cv, 34, 0); set16(cv, 36, 0);
    set32(cv, 38, 0);
    set32(cv, 42, offset);
    central.set(f.name, 46);
    centrals.push(central);
    offset += local.length + f.bytes.length;
  });

  const centralSize = centrals.reduce((a, b) => a + b.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  set32(ev, 0, 0x06054b50);
  set16(ev, 8, prepared.length); set16(ev, 10, prepared.length);
  set32(ev, 12, centralSize); set32(ev, 16, offset);
  set16(ev, 20, 0);

  return new Blob([...locals, ...centrals, end], { type: 'application/zip' });
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 6000);
}

export function downloadText(text, filename) {
  download(new Blob([text], { type: 'text/plain;charset=utf-8' }), filename);
}

/** 批量导出：items = [{ name, pages }]，其中 pages 是 result.pages */
export async function exportBatchPdfs(items, { dpi = 160, onProgress } = {}) {
  const files = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    onProgress?.(i + 1, items.length, item.name);
    const pdf = await buildPdfBlob(item.pages, { dpi });
    const base = String(item.name || `试卷${i + 1}`).replace(/[\\/:*?"<>|]/g, '_');
    files.push({ name: `${String(i + 1).padStart(2, '0')}-${base}.pdf`, data: pdf });
  }
  const zip = await zipStore(files);
  download(zip, `试卷工坊-批量导出-${files.length}套.zip`);
  return zip;
}

/** 题库体检：只统计真实存在的数据，不显示编造的「覆盖率」 */
export function bankHealth(DATA) {
  const stats = DATA.stats?.subjects ?? {};
  const labels = {
    math: '数学', chinese: '语文', english: '英语', physics: '物理', chemistry: '化学',
  };
  const rows = Object.entries(stats).map(([key, s]) => ({
    name: labels[key] ?? key,
    count: s.questions ?? 0,
    note: `知识点 ${s.topics ?? 0} · 单元 ${s.units ?? 0}`,
    level: (s.questions ?? 0) >= 2000 ? '充足' : (s.questions ?? 0) >= 300 ? '可用' : '偏少',
  }));
  rows.push({
    name: '小学科学',
    count: DATA.science?.length ?? 0,
    note: '自编观察题，低年级以口头表达为主',
    level: (DATA.science?.length ?? 0) >= 500 ? '充足' : (DATA.science?.length ?? 0) >= 100 ? '可用' : '偏少',
  });
  rows.push({
    name: '自编题库',
    count: DATA.bank?.length ?? 0,
    note: '手写核心题，跨题型使用',
    level: (DATA.bank?.length ?? 0) >= 100 ? '充足' : '偏少',
  });
  rows.push({
    name: '真题库',
    count: DATA.examBank?.length ?? 0,
    note: '公开试卷切题；启动后后台读取',
    level: (DATA.examBank?.length ?? 0) >= 10000 ? '充足' : (DATA.examBank?.length ?? 0) >= 1000 ? '可用' : '待载入',
  });
  return rows;
}

/**
 * v0.32.0 题库包预览 / 校验。
 * 只用来发现「文件坏了 / 包被换了」，不防恶意伪造 —— 包里的题最终还要人工抽查。
 */
export function examPackInfo(pack) {
  if (!pack || typeof pack !== 'object') throw new Error('不是合法的 JSON 对象');
  if (!Array.isArray(pack.items) || !pack.items.length) throw new Error('包里没有 items 数组');
  const usable = pack.items.filter((q) => q && typeof q.q === 'string' && q.q.trim().length >= 6);
  if (!usable.length) throw new Error('题库包里没有可用题目');
  const raw = JSON.stringify(pack.items);
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const checksum = h.toString(16).padStart(8, '0');
  const declared = String(pack.checksum ?? '').trim();
  if (declared && declared.toLowerCase() !== checksum) {
    throw new Error('校验值不对：包内容可能损坏或被改过');
  }
  return {
    count: usable.length,
    version: String(pack.version ?? '1'),
    source: String(pack.source ?? '未标注'),
    checksum,
  };
}
