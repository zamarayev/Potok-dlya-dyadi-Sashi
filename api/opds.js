import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const TIMEOUT_MS = 12000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const CHUNK_BYTES = 2 * 1024 * 1024;

function json(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}
function isPrivateAddress(address) {
  if (address.includes(":")) {
    const value = address.toLowerCase();
    return value === "::1" || value === "::" || value.startsWith("fc") ||
      value.startsWith("fd") || value.startsWith("fe8") ||
      value.startsWith("fe9") || value.startsWith("fea") ||
      value.startsWith("feb") || value.startsWith("::ffff:127.") ||
      value.startsWith("::ffff:10.") || value.startsWith("::ffff:192.168.");
  }
  const p = address.split(".").map(Number);
  return p[0] === 0 || p[0] === 10 || p[0] === 127 ||
    (p[0] === 169 && p[1] === 254) ||
    (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
    (p[0] === 192 && p[1] === 168) || p[0] >= 224;
}
async function checkedUrl(value, expectedHost) {
  let url;
  try { url = new URL(String(value || "")); }
  catch (_) { throw new Error("Укажите корректный адрес OPDS-каталога."); }
  if (url.protocol !== "https:" || url.username || url.password ||
      url.port && url.port !== "443" || url.hostname.length > 253 ||
      url.hostname === "localhost" || url.hostname.endsWith(".localhost") ||
      url.hostname.endsWith(".local") || url.hostname.endsWith(".internal")) {
    throw new Error("Разрешены только публичные HTTPS-адреса OPDS.");
  }
  if (expectedHost && url.hostname.toLowerCase() !== expectedHost.toLowerCase()) {
    throw new Error("Ссылка ведёт на другой сервер; переход остановлен.");
  }
  const ipVersion = isIP(url.hostname);
  if (ipVersion) {
    if (isPrivateAddress(url.hostname)) throw new Error("Локальные адреса запрещены.");
  } else {
    const addresses = await lookup(url.hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(item => isPrivateAddress(item.address))) {
      throw new Error("Адрес каталога не является публичным.");
    }
  }
  return url;
}
async function fetchPublic(url, expectedHost, extraHeaders = {}) {
  let current = await checkedUrl(url, expectedHost);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    for (let hop = 0; hop <= 3; hop++) {
      const response = await fetch(current.href, {
        redirect: "manual", signal: controller.signal,
        headers: { Accept: "application/atom+xml, application/xml, application/epub+zip, application/octet-stream;q=0.8", ...extraHeaders }
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        if (!response.ok && response.status !== 206) throw new Error("Каталог ответил HTTP " + response.status + ".");
        return response;
      }
      const location = response.headers.get("location");
      if (!location) throw new Error("Пустое перенаправление от каталога.");
      current = await checkedUrl(new URL(location, current).href, expectedHost || current.hostname);
    }
    throw new Error("Слишком много перенаправлений.");
  } finally { clearTimeout(timer); }
}
function xmlDecode(value) {
  return String(value || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}
function tag(block, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = block.match(new RegExp("<(?:[\\w.-]+:)?" + escaped + "\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?" + escaped + "\\s*>", "i"));
  return match ? xmlDecode(match[1].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()) : "";
}
function links(block, base) {
  const out = [];
  for (const match of block.matchAll(/<(?:[\w.-]+:)?link\b([^>]*)\/?\s*>/gi)) {
    const attrs = {};
    for (const a of match[1].matchAll(/([\w:.-]+)\s*=\s*(["'])(.*?)\2/g)) attrs[a[1].toLowerCase()] = xmlDecode(a[3]);
    if (!attrs.href) continue;
    try { out.push({ rel: attrs.rel || "", type: attrs.type || "", href: new URL(attrs.href, base).href, title: attrs.title || "" }); } catch (_) {}
  }
  return out;
}
function parseFeed(xml, base) {
  const entries = [];
  for (const match of xml.matchAll(/<(?:[\w.-]+:)?entry\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?entry\s*>/gi)) {
    const block = match[1], itemLinks = links(block, base);
    const acquisition = itemLinks.find(link => /opds-spec\.org\/acquisition/i.test(link.rel));
    const alternate = itemLinks.find(link => /(?:^|\s)alternate(?:\s|$)/i.test(link.rel)) || itemLinks.find(link => /html/i.test(link.type));
    const licenseLink = itemLinks.find(link => /(?:^|\s)license(?:\s|$)/i.test(link.rel));
    const rights = [tag(block, "rights"), tag(block, "license"), licenseLink?.title || "", licenseLink?.href || ""].filter(Boolean).join(" ");
    const allowed = /public\s*domain|public-domain|creativecommons\.org|creative commons|\bcc0\b|\bcc[- ]by(?:[- ]sa)?\b/i.test(rights);
    const sameHostAcquisition = acquisition && new URL(acquisition.href).hostname === new URL(base).hostname;
    const author = [...block.matchAll(/<(?:[\w.-]+:)?author\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?author\s*>/gi)]
      .map(item => tag(item[1], "name")).filter(Boolean).join(", ");
    const title = tag(block, "title");
    if (!title) continue;
    entries.push({
      id: tag(block, "id") || title, title, author,
      summary: tag(block, "summary") || tag(block, "content"),
      rights, downloadUrl: sameHostAcquisition && allowed ? acquisition.href : null,
      downloadFormat: acquisition ? (acquisition.type || "").toLowerCase().includes("epub") ? "EPUB" : (acquisition.type || "").toLowerCase().includes("fb2") ? "FB2" : "" : "",
      readUrl: alternate ? alternate.href : null,
      recordUrl: alternate ? alternate.href : (acquisition ? acquisition.href : null),
      source: "OPDS-каталог", licenseConfirmed: allowed
    });
  }
  const feedLinks = links(xml, base);
  const search = feedLinks.find(link => /(?:^|\s)search(?:\s|$)/i.test(link.rel));
  const next = feedLinks.find(link => /(?:^|\s)next(?:\s|$)/i.test(link.rel));
  return { entries, search, next };
}
async function readFeed(url, expectedHost) {
  const response = await fetchPublic(url, expectedHost);
  const type = response.headers.get("content-type") || "";
  if (!/xml|atom|opds|text\//i.test(type)) throw new Error("Ссылка не вернула OPDS/XML-каталог.");
  const xml = (await response.text()).slice(0, 4 * 1024 * 1024);
  if (!/<(?:[\w.-]+:)?feed\b/i.test(xml)) throw new Error("В ответе не найден Atom/OPDS feed.");
  return { xml, url: response.url || url, parsed: parseFeed(xml, response.url || url) };
}
async function searchCatalog(req, res) {
  const catalogUrl = String(req.body?.catalogUrl || "").trim();
  const author = String(req.body?.author || "").trim().slice(0, 180);
  const title = String(req.body?.title || "").trim().slice(0, 240);
  if (!catalogUrl || (!author && !title)) return json(res, 400, { error: "Укажите адрес каталога и автора или название." });
  try {
    const catalog = await readFeed(catalogUrl);
    const host = new URL(catalog.url).hostname;
    let searchUrl = catalog.parsed.search?.href;
    if (searchUrl) {
      const template = searchUrl.replace(/\{(?:\?[^}]+)?searchTerms\}/gi, encodeURIComponent([author, title].filter(Boolean).join(" ")))
        .replace(/\{count\}/gi, "30").replace(/\{startPage\}/gi, "1");
      searchUrl = template;
    } else {
      const target = new URL(catalog.url);
      target.searchParams.set("q", [author, title].filter(Boolean).join(" "));
      searchUrl = target.href;
    }
    const result = await readFeed(searchUrl, host);
    const results = result.parsed.entries.slice(0, 30).map(book => ({ ...book, source: new URL(catalog.url).hostname }));
    return json(res, 200, { results, nextUrl: result.parsed.next?.href || null, feedUrl: result.url, catalog: new URL(catalog.url).hostname });
  } catch (error) {
    return json(res, 502, { error: String(error.message || "Не удалось прочитать OPDS-каталог.") });
  }
}
async function downloadFile(req, res) {
  const catalogUrl = String(req.body?.catalogUrl || "");
  const feedUrl = String(req.body?.feedUrl || "");
  const downloadUrl = String(req.body?.url || "");
  let host;
  try {
    host = (await checkedUrl(catalogUrl)).hostname;
    const feed = await readFeed(feedUrl, host);
    const licensed = feed.parsed.entries.some(entry => entry.licenseConfirmed && entry.downloadUrl === downloadUrl);
    if (!licensed) return json(res, 403, { error: "Каталог не подтвердил свободную лицензию для этого файла." });
  } catch (error) { return json(res, 403, { error: error.message }); }
  let url;
  try { url = await checkedUrl(downloadUrl, host); }
  catch (error) { return json(res, 403, { error: error.message }); }
  const start = Number.isSafeInteger(req.body?.start) && req.body.start >= 0 ? req.body.start : 0;
  const end = Math.min(start + CHUNK_BYTES - 1, Number.isSafeInteger(req.body?.end) && req.body.end >= start ? req.body.end : start + CHUNK_BYTES - 1);
  if (start >= MAX_FILE_BYTES) return json(res, 413, { error: "Файл превышает лимит 20 МБ." });
  try {
    const response = await fetchPublic(url.href, host, { Range: `bytes=${start}-${end}` });
    const reader = response.body?.getReader();
    const chunks = []; let size = 0;
    if (reader) {
      while (true) {
        const part = await reader.read(); if (part.done) break;
        size += part.value.byteLength;
        if (size > CHUNK_BYTES) { await reader.cancel(); throw new Error("Источник не поддерживает загрузку файла частями."); }
        chunks.push(part.value);
      }
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const range = response.headers.get("content-range") || "";
    let total = null, actualStart = start;
    const match = range.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
    if (match) { actualStart = Number(match[1]); total = Number(match[3]); }
    else if (response.status === 200) { if (start) throw new Error("Каталог не поддерживает продолжение загрузки."); total = size; }
    if (total !== null && total > MAX_FILE_BYTES) throw new Error("Файл превышает лимит 20 МБ.");
    if (actualStart !== start) throw new Error("Источник вернул неверный фрагмент файла.");
    res.statusCode = response.status === 206 ? 206 : 200;
    res.setHeader("Content-Type", response.headers.get("content-type") || "application/octet-stream");
    res.setHeader("X-File-Start", String(actualStart));
    if (total !== null) res.setHeader("X-File-Size", String(total));
    res.setHeader("X-File-Done", String(total !== null && actualStart + size >= total));
    res.setHeader("Cache-Control", "no-store");
    res.end(Buffer.from(bytes));
  } catch (error) { json(res, 502, { error: String(error.message || "Не удалось скачать файл.") }); }
}
export default async function handler(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return json(res, 405, { error: "Method not allowed" }); }
  if (req.body?.action === "download") return downloadFile(req, res);
  return searchCatalog(req, res);
}
