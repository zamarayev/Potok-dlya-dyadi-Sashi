// Vercel serverless endpoint for public Litlib pages.
// No cookies, login, paywall bypass, proxy rotation, or User-Agent spoofing.
const ALLOWED_HOSTS = new Set(["litlib.net", "www.litlib.net"]);
const MAX_HTML_BYTES = 3 * 1024 * 1024;
const MAX_BATCH = 5;
const MAX_PAGES = 2000;

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_, e) => {
    const k = e.toLowerCase();
    if (k === "amp") return "&";
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "quot") return '"';
    if (k === "apos") return "'";
    if (k === "nbsp") return " ";
    const n = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
  });
}

function parseHtml(html) {
  const root = { tag: "root", attrs: {}, children: [], parent: null };
  const stack = [root];
  const voids = new Set(["area","base","br","col","embed","hr","img","input","link","meta","param","source","track","wbr"]);
  const tokens = String(html).match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[a-zA-Z][^>]*>|[^<]+/g) || [];
  for (const token of tokens) {
    if (token.startsWith("<!--") || /^<!/i.test(token)) continue;
    if (/^<\//.test(token)) {
      const tag = (token.match(/^<\/\s*([\w:-]+)/) || [,""])[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) { stack.length = i; break; }
      }
      continue;
    }
    if (/^</.test(token)) {
      const tag = (token.match(/^<\s*([\w:-]+)/) || [,""])[1].toLowerCase();
      if (!tag) continue;
      const attrs = {};
      const tail = token.slice(tag.length + 1, -1);
      const re = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let m;
      while ((m = re.exec(tail))) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
      const node = { tag, attrs, children: [], parent: stack[stack.length - 1] };
      node.parent.children.push(node);
      if (!voids.has(tag) && !/\/\s*>$/.test(token)) stack.push(node);
      continue;
    }
    const parent = stack[stack.length - 1];
    parent.children.push({ text: decodeEntities(token), parent });
  }
  const blocked = /^(script|style|noscript|svg|nav|header|footer|aside|form|button|select|option)$/;
  const noise = /(menu|nav|header|footer|sidebar|advert|banner|pagination|login|social|toolbar|breadcrumb)/i;
  function prune(node) {
    node.children = node.children.filter(child => {
      if (child.text !== undefined) return true;
      const cls = (child.attrs.class || "") + " " + (child.attrs.id || "");
      return !blocked.test(child.tag) && !noise.test(cls);
    });
    node.children.forEach(child => { if (child.text === undefined) prune(child); });
  }
  prune(root);
  function textOf(node) {
    if (node.text !== undefined) return node.text;
    const block = /^(p|div|section|article|main|h1|h2|h3|h4|li|blockquote|br|tr)$/;
    const inner = node.children.map(textOf).join("");
    return block.test(node.tag) ? "\n" + inner + "\n" : inner;
  }
  const elements = [];
  function walk(node) {
    if (node.text !== undefined) return;
    elements.push(node);
    node.children.forEach(walk);
  }
  walk(root);
  const candidates = elements.filter(n => n.tag !== "root" && n.children.length);
  let best = null, bestScore = -1;
  for (const n of candidates) {
    const txt = textOf(n).replace(/[ \t\u00a0]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
    if (txt.length < 40) continue;
    const meta = (n.attrs.class || "") + " " + (n.attrs.id || "");
    const semantic = n.tag === "article" || n.tag === "main" ? 1200 : 0;
    const named = /(reader|read-text|book-text|chapter-text|text-content|content|book-body|chapter|reader-text)/i.test(meta) ? 900 : 0;
    const penalty = /(comment|review|recommend|related)/i.test(meta) ? 700 : 0;
    const score = semantic + named + Math.min(txt.length, 1000) - penalty;
    if (score > bestScore) { best = txt; bestScore = score; }
  }
  if (!best) best = textOf(root);
  const titleNode = elements.find(n => n.tag === "h1" && textOf(n).trim());
  const title = titleNode ? textOf(titleNode).trim() : "";
  return { text: best, title };
}

function cleanPage(html, page, responseInfo = {}) {
  const parsed = parseHtml(html);
  const rawText = decodeEntities(String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " "));
  const allText = parsed.text;
  const normalizeText = value => String(value)
    .replace(/\r/g, "")
    .replace(/[ \t\u00a0]+/g, " ")
    .split("\n")
    .map(line => line.trim())
    .filter(line => line && !/^(назад|далее|войти|создать аккаунт|правообладателям|политика конфиденциальности|полная версия сайта|🗂️ жанры|🆕 новые книги|💬 отзывы|⭐ рейтинг|➕ добавить книгу|📝 блоги)$/i.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  let text = normalizeText(parsed.text);
  // Some publisher pages use malformed markup. Fall back to visible text
  // rather than rejecting readable content solely because the tree parser
  // could not reconstruct the expected block structure.
  if (text.length < 40) {
    const visibleText = String(html)
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>|<\/(p|div|article|section|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, " ");
    text = normalizeText(decodeEntities(visibleText));
  }
  const totalMatch = rawText.match(/\b(\d+)\s+из\s+(\d+)\b/i);
  const heading = allText.match(/([^\n]{2,180})\s+[—–-]\s+Страница\s+\d+/i);
  const title = parsed.title || (heading ? heading[1].trim() : "");
  if (text.length < 40) {
    const diagnostic = rawText.replace(/\s+/g, " ").trim().slice(0, 180);
    const lowerHtml = String(html).toLowerCase();
    const countTag = tag => (lowerHtml.match(new RegExp("<" + tag + "(?:\\s|>)", "g")) || []).length;
    const indicators = [
      ["script", countTag("script")],
      ["iframe", countTag("iframe")],
      ["article", countTag("article")],
      ["main", countTag("main")],
      ["body", countTag("body")]
    ];
    const embedded = [
      "__next_data__",
      "application/ld+json",
      "__initial_state__",
      "window.__",
      "application/json",
      "reader"
    ].filter(marker => lowerHtml.includes(marker));
    const scriptTags = [...String(html).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].slice(0, 3);
    const scriptInfo = scriptTags.map((m, i) => {
      const src = (m[1].match(/\bsrc\s*=\s*["']([^"']+)["']/i) || [])[1];
      const inline = (m[2] || "").replace(/\s+/g, " ").trim().slice(0, 120).replace(/[A-Za-z0-9_-]{36,}/g, "[скрыто]");
      return "script" + (i + 1) + ": " + (src ? "src=" + src.slice(0, 120) : "inline=" + (inline || "пусто"));
    });
    const preview = String(html).replace(/\s+/g, " ").trim().slice(0, 220).replace(/[A-Za-z0-9_-]{36,}/g, "[скрыто]");
    const diagnosticDetails = [
      "HTTP: " + (responseInfo.status || "неизвестен"),
      "Content-Type: " + (responseInfo.contentType || "не указан"),
      "Content-Length: " + (responseInfo.contentLength || "не указан"),
      "Server: " + (responseInfo.server || "не указан"),
      "URL ответа: " + (responseInfo.finalUrl || "неизвестен"),
      "HTML: " + Buffer.byteLength(String(html), "utf8") + " байт",
      "текст вне script/style: " + rawText.length + " символов",
      ...indicators.map(([name, count]) => name + ": " + count),
      ...scriptInfo,
      "фрагмент HTML: " + (preview || "пусто"),
      "признаки встроенных данных: " + (embedded.join(", ") || "не найдены")
    ].join("; ");
    if (/captcha|cloudflare|access denied|forbidden|robot|javascript|document\\.cookie|location\\.reload|user_[a-z0-9_]+=|провер(ка|ьте),? что вы не робот/i.test(diagnostic + " " + html.slice(0, 2000))) {
      throw new Error("Сайт Litlib запросил проверку доступа вместо страницы книги. Автоматическая загрузка этой книги сейчас невозможна; проверку нельзя пройти в фоновом режиме. Неполная книга не сохранена.");
    }
    throw new Error("В ответе Litlib нет читаемого текста книги (заголовок: " + (parsed.title || "не найден") + "; фрагмент ответа: " + (diagnostic || "пусто") + "). Диагностика: " + diagnosticDetails + ".");
  }
  return { page, text, title, total: totalMatch ? Number(totalMatch[2]) : null };
}

async function fetchPage(bookId, page) {
  const url = new URL("/bk/" + bookId + "/read/" + page, "https://litlib.net");
  let response;
  let finalUrl = url;
  try {
    response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(9000) });
  } catch (e) {
    throw new Error("Не удалось связаться с Litlib: " + (e.name === "TimeoutError" ? "истекло время ожидания." : "сетевая ошибка."));
  }
  for (let redirects = 0; response.status >= 300 && response.status < 400 && redirects < 3; redirects++) {
    const location = response.headers.get("location");
    if (!location) break;
    const next = new URL(location, url);
    if (next.protocol !== "https:" || !ALLOWED_HOSTS.has(next.hostname)) throw new Error("Litlib перенаправил на другой сайт; переход остановлен.");
    response = await fetch(next, { redirect: "manual", signal: AbortSignal.timeout(9000) });
    finalUrl = next;
  }
  if (response.status === 403 || response.status === 401) throw new Error("Litlib отказал в доступе к странице (HTTP " + response.status + "). Обходить ограничение не будем.");
  if (!response.ok) throw new Error("Litlib вернул HTTP " + response.status + " на странице " + page + ".");
  const type = response.headers.get("content-type") || "";
  if (!/text\/html/i.test(type)) throw new Error("Litlib вернул не HTML-страницу.");
  const reader = response.body && response.body.getReader ? response.body.getReader() : null;
  let html = "";
  if (reader) {
    const decoder = new TextDecoder();
    let size = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_HTML_BYTES) { await reader.cancel(); throw new Error("Страница слишком большая для безопасной обработки."); }
      html += decoder.decode(part.value, { stream: true });
    }
    html += decoder.decode();
  } else {
    html = await response.text();
    if (Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) throw new Error("Страница слишком большая для безопасной обработки.");
  }
  if (!html.trim()) {
    const details = {
      page,
      status: response.status,
      contentType: type || "не указан",
      contentLength: response.headers.get("content-length") || "не указан",
      server: response.headers.get("server") || "не указан",
      finalUrl: url.href
    };
    console.warn("[litlib-import] Empty response body", details);
    throw new Error("Litlib вернул пустое тело страницы " + page + " (HTTP " + response.status + "; Content-Type: " + (type || "не указан") + "; Content-Length: " + (response.headers.get("content-length") || "не указан") + "). Это ответ источника, а не ошибка разбора текста.");
  }
  return cleanPage(html, page, {
    status: response.status,
    contentType: type,
    contentLength: response.headers.get("content-length"),
    server: response.headers.get("server"),
    finalUrl: finalUrl.href
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return send(res, 405, { error: "Используйте POST." });
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin) {
    try {
      const o = new URL(origin);
      if (o.host !== host) return send(res, 403, { error: "Запрос с другого сайта запрещён." });
    } catch (_) { return send(res, 403, { error: "Некорректный источник запроса." }); }
  }
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (_) { body = null; } }
  if (!body || typeof body.url !== "string") return send(res, 400, { error: "Вставьте ссылку на страницу книги Litlib." });
  let input;
  try { input = new URL(body.url); } catch (_) { return send(res, 400, { error: "Некорректная ссылка." }); }
  if (input.protocol !== "https:" || !ALLOWED_HOSTS.has(input.hostname) || input.username || input.password || (input.port && input.port !== "443")) {
    return send(res, 400, { error: "Пока поддерживаются только публичные HTTPS-ссылки Litlib." });
  }
  const match = input.pathname.match(/^\/bk\/(\d+)(?:\/read(?:\/(\d+))?)?\/?$/);
  if (!match) return send(res, 400, { error: "Нужна ссылка на книгу Litlib вида https://www.litlib.net/bk/ID или https://www.litlib.net/bk/ID/read/НОМЕР." });
  const bookId = match[1];
  const fromPage = Number(body.fromPage || 1);
  const limit = Math.min(MAX_BATCH, Math.max(1, Number(body.limit || MAX_BATCH)));
  if (!Number.isSafeInteger(fromPage) || fromPage < 1 || fromPage > MAX_PAGES) return send(res, 400, { error: "Некорректный номер страницы." });
  try {
    const pages = [];
    let total = null, title = "";
    for (let page = fromPage; page < fromPage + limit && page <= MAX_PAGES; page++) {
      const item = await fetchPage(bookId, page);
      if (item.page !== page || !item.text) throw new Error("Не удалось подтвердить номер страницы " + page + ".");
      if (item.total) {
        if (total && total !== item.total) throw new Error("Число страниц изменилось во время загрузки.");
        total = item.total;
      }
      if (item.title && !title) title = item.title;
      pages.push({ page: item.page, text: item.text });
      if (total && page >= total) break;
      await new Promise(resolve => setTimeout(resolve, 120));
    }
    if (!total) return send(res, 422, { error: "Не удалось определить общее число страниц. Полную книгу нельзя проверить, поэтому импорт остановлен." });
    return send(res, 200, { pages, total, title, bookId, nextPage: pages.length ? pages[pages.length - 1].page + 1 : fromPage, done: pages.length > 0 && pages[pages.length - 1].page >= total });
  } catch (e) {
    return send(res, 422, { error: e && e.message ? e.message : "Не удалось загрузить страницы." });
  }
};
