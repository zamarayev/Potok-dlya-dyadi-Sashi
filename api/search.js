// Search public book catalogs. Full-file downloads are limited to explicitly published Project Gutenberg files.
const TIMEOUT_MS = 10000;
const CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

function json(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}
async function get(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return await response.json();
  } finally { clearTimeout(timer); }
}
async function getText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: "text/html" } });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return (await response.text()).slice(0, 3 * 1024 * 1024);
  } finally { clearTimeout(timer); }
}
function decodeHtml(value) {
  return String(value || "").replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&").replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">");
}
function safeUrl(value, hosts) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && hosts.includes(url.hostname) && !url.username && !url.password && (!url.port || url.port === "443") ? url.href : null;
  } catch (_) { return null; }
}
function safeGutenbergFile(value) {
  const href = safeUrl(value, ["www.gutenberg.org", "aleph.gutenberg.org"]);
  if (!href) return null;
  const url = new URL(href);
  const cachePath = /^\/cache\/epub\/\d+\/[^/]+\.(?:epub|txt(?:\.utf-8)?|html?)$/i.test(url.pathname);
  const ebookPath = /^\/ebooks\/\d+\.(?:epub(?:3)?(?:\.images|\.noimages)?|txt(?:\.utf-8)?|html(?:\.images)?)$/i.test(url.pathname);
  return cachePath || ebookPath ? href : null;
}
function clean(value, max = 600) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function transliterateAuthor(value) {
  return String(value || "").toLocaleLowerCase()
    .replace(/[а-яёіїєґ]/g, char => ({
      а:"a", б:"b", в:"v", г:"h", ґ:"g", д:"d", е:"e", ё:"yo", ж:"zh", з:"z",
      и:"y", і:"i", ї:"yi", й:"y", к:"k", л:"l", м:"m", н:"n", о:"o", п:"p",
      р:"r", с:"s", т:"t", у:"u", ф:"f", х:"kh", ц:"ts", ч:"ch", ш:"sh",
      щ:"shch", ъ:"", ы:"y", ь:"", э:"e", ю:"yu", я:"ya", є:"ye"
    })[char] || char);
}
function catalogSearchShortcut(source, url, author, title) {
  const query = [author, title].filter(Boolean).join(" ");
  const target = new URL(url);
  const parameter = source === "Lib in UA" ? "s" :
    source === "УкрЛіб" ? "Q" : source === "Lib.ru" ? "Search" : "q";
  target.searchParams.set(parameter, query);
  return {
    id: "search:" + source.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    title: "Пошук у каталозі: " + query,
    author: author || "",
    year: null,
    source,
    language: source === "УкрЛіб" || source === "Беринда" || source === "Lib in UA" ? "uk" : source === "Lib.ru" ? "ru" : "",
    description: "Це перехід до результатів пошуку на сайті каталогу. Доступність повного тексту та умови читання визначає сам каталог.",
    downloadUrl: null,
    readUrl: target.href,
    recordUrl: target.href,
    kind: "catalog-search",
    externalSearch: true
  };
}
async function librukAuthor(author, title) {
  if (!author) return [];
  const html = await getText("https://libruk.com.ua/writers/");
  const terms = normalizeQuery(author).split(/\s+/).filter(Boolean);
  const anchors = html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi);
  let authorUrl = null, authorName = "";
  for (const match of anchors) {
    const href = safeUrl(new URL(match[1], "https://libruk.com.ua").href, ["libruk.com.ua"]);
    const label = normalizeQuery(decodeHtml(match[2].replace(/<[^>]*>/g, " ")));
    if (!href || !href.startsWith("https://libruk.com.ua/") || href === "https://libruk.com.ua/writers/") continue;
    if (terms.length && terms.every(term => label.includes(term))) {
      authorUrl = href; authorName = clean(decodeHtml(match[2].replace(/<[^>]*>/g, " ")), 180); break;
    }
  }
  if (!authorUrl) return [];
  const page = await getText(authorUrl);
  const heading = page.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  const name = clean(decodeHtml((heading && heading[1] || authorName).replace(/<[^>]*>/g, " ")), 180) || author;
  return [{
    id: "libruk-author:" + authorUrl,
    title: "Твори автора: " + name,
    author: name,
    year: null,
    source: "Libruk", language: "uk",
    description: "Сторінка автора в українській електронній бібліотеці. На ній зібрано перелік творів; доступність читання та файлів указана для кожного твору окремо.",
    downloadUrl: null,
    readUrl: authorUrl,
    recordUrl: authorUrl,
    kind: "catalog-search",
    externalSearch: true
  }];
}
function normalizeQuery(value) {
  return String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
async function internetArchive(author, title) {
  const parts = ["mediatype:texts"];
  if (author) parts.push('creator:"' + author.replace(/"/g, " ") + '"');
  if (title) parts.push('title:"' + title.replace(/"/g, " ") + '"');
  const params = new URLSearchParams({
    q: parts.join(" AND "),
    fl: "identifier,title,creator,date,year,description,language,licenseurl,mediatype",
    rows: "12", page: "1", output: "json"
  });
  const data = await get("https://archive.org/advancedsearch.php?" + params);
  return ((data.response && data.response.docs) || []).map(item => {
    const creators = Array.isArray(item.creator) ? item.creator : [item.creator];
    const identifier = clean(item.identifier, 180);
    const record = identifier ? safeUrl("https://archive.org/details/" + encodeURIComponent(identifier), ["archive.org"]) : null;
    return {
      id: "ia:" + identifier, title: clean(item.title) || "Без названия",
      author: creators.map(value => clean(value, 180)).filter(Boolean).join(", "),
      year: clean(item.year || item.date, 20) || null,
      source: "Internet Archive", language: Array.isArray(item.language) ? item.language[0] : item.language, description: clean(item.description, 420),
      downloadUrl: null, readUrl: record, recordUrl: record, kind: "read",
      accessNote: "Цифровая копия или запись в Internet Archive. Возможность чтения зависит от прав и режима доступа: открытый доступ, ограниченный просмотр или библиотечная выдача."
    };
  }).filter(item => item.id !== "ia:" && item.readUrl);
}
async function locBooks(author, title) {
  const term = author || title;
  const params = new URLSearchParams({ fo: "json", q: term.replace(/"/g, " "), c: "12" });
  const data = await get("https://www.loc.gov/books/?" + params);
  return (data.results || []).map(item => {
    const contributors = Array.isArray(item.contributors) ? item.contributors : [];
    const record = safeUrl(item.url, ["www.loc.gov", "loc.gov"]);
    return {
      id: "loc:" + clean(item.id || item.url, 240),
      title: clean(item.title) || "Без названия",
      author: contributors.map(value => clean(value, 180)).filter(Boolean).join(", "),
      year: clean(item.date || item.issued, 20) || null,
      source: "Library of Congress", language: Array.isArray(item.language) ? item.language[0] : item.language, description: clean(item.description, 420),
      downloadUrl: null, readUrl: record, recordUrl: record, kind: "catalog",
      accessNote: "Запись из оцифрованных книжных коллекций Библиотеки Конгресса США. Это не полный общий каталог библиотеки; полный текст может быть недоступен онлайн."
    };
  }).filter(item => item.id !== "loc:" && item.readUrl);
}
async function googleBooks(author, title) {
  const terms = [title && "intitle:" + title, author && "inauthor:" + author].filter(Boolean).join(" ");
  const params = new URLSearchParams({ q: terms, maxResults: "10", printType: "books", country: "UA" });
  const data = await get("https://www.googleapis.com/books/v1/volumes?" + params);
  return (data.items || []).map(item => {
    const volume = item.volumeInfo || {}, access = item.accessInfo || {}, sale = item.saleInfo || {};
    const full = access.viewability === "ALL_PAGES" || access.accessViewStatus === "FULL_PUBLIC_DOMAIN";
    return {
      id: "gb:" + item.id, title: clean(volume.title) || "Без названия",
      author: (volume.authors || []).join(", "), year: (volume.publishedDate || "").slice(0, 4) || null,
      source: "Google Книги", language: volume.language, description: clean(volume.description),
      downloadUrl: null, downloadFormat: null,
      readUrl: safeUrl(access.webReaderLink, ["books.google.com"]),
      recordUrl: safeUrl(volume.infoLink, ["books.google.com"]) || "https://books.google.com/",
      kind: full ? "full" : access.viewability === "PARTIAL" ? "preview" : sale.saleability === "FOR_SALE" ? "purchase" : "catalog",
      accessNote: full ? "Полный просмотр отмечен Google; прямой файл для импорта не предоставлен." :
        access.viewability === "PARTIAL" ? "Доступен только ознакомительный просмотр." :
        sale.saleability === "FOR_SALE" ? "Книгу можно приобрести у Google." : "Полный просмотр не подтверждён."
    };
  });
}
async function gutenberg(author, title) {
  const query = [author, title].filter(Boolean).join(" ");
  const data = await get("https://gutendex.com/books?" + new URLSearchParams({ search: query }));
  return (data.results || []).map(item => {
    const formats = item.formats || {};
    const epub = safeGutenbergFile(formats["application/epub+zip"]);
    const txt = safeGutenbergFile(formats["text/plain; charset=utf-8"] || formats["text/plain; charset=us-ascii"] || formats["text/plain"]);
    const html = safeGutenbergFile(formats["text/html; charset=utf-8"] || formats["text/html"]);
    const isPublicDomain = item.copyright === false;
    const download = isPublicDomain ? (epub || txt || html) : null;
    const read = safeGutenbergFile(formats["text/html; charset=utf-8"] || formats["text/html"]);
    return {
      id: "pg:" + item.id, title: clean(item.title) || "Без названия",
      author: (item.authors || []).map(a => a.name).join(", "), year: null,
      source: "Project Gutenberg", language: (item.languages || [])[0],
      description: (item.languages || []).join(", ") + " · скачиваний: " + (item.download_count || 0),
      downloadUrl: download, downloadFormat: epub ? "EPUB" : txt ? "TXT" : html ? "HTML" : null,
      readUrl: read || safeUrl("https://www.gutenberg.org/ebooks/" + item.id, ["www.gutenberg.org"]),
      previewUrl: read,
      recordUrl: safeUrl("https://www.gutenberg.org/ebooks/" + item.id, ["www.gutenberg.org"]),
      kind: download ? "full" : "catalog",
      accessNote: download ? "Полный файл опубликован в открытом каталоге Project Gutenberg. Учитывай территориальные ограничения авторского права." : item.copyright === true ? "В каталоге отмечены авторские ограничения; прямое скачивание не предлагается." : "Карточка книги; разрешённость полного скачивания не подтверждена."
    };
  });
}
async function wikisource(host, source, author, title) {
  const api = "https://" + host + "/w/api.php";
  let pages = [];
  if (author) {
    // Author pages are the reliable metadata index: their links point to works by that author.
    // Search only the dedicated author namespace, never arbitrary mentions in book text.
    const authorQueries = [...new Set([author, ...author.split(/\\s+(?:и|та|and|&)\\s+/i)].map(value => value.trim()).filter(Boolean))];
    const authorGroups = await Promise.all(authorQueries.map(async query => {
      const authorParams = new URLSearchParams({
        action: "query", generator: "search", gsrsearch: query, gsrnamespace: "102", gsrlimit: "5",
        prop: "links|info", plnamespace: "0", pllimit: "50", inprop: "url",
        format: "json", formatversion: "2"
      });
      const authorData = await get(api + "?" + authorParams);
      return (authorData.query && authorData.query.pages) || [];
    }));
    const authorPages = authorGroups.flat();
    const titles = [...new Set(authorPages.flatMap(page => (page.links || []).map(link => link.title)).filter(Boolean))].slice(0, 40);
    if (titles.length) {
      const workParams = new URLSearchParams({
        action: "query", titles: titles.join("|"), prop: "extracts|info",
        exintro: "1", explaintext: "1", inprop: "url",
        format: "json", formatversion: "2"
      });
      const workData = await get(api + "?" + workParams);
      pages = (workData.query && workData.query.pages) || [];
    }
  } else if (title) {
    const titleParams = new URLSearchParams({
      action: "query", generator: "search", gsrsearch: title, gsrnamespace: "0", gsrlimit: "12",
      prop: "extracts|info", exintro: "1", explaintext: "1", inprop: "url",
      format: "json", formatversion: "2"
    });
    const titleData = await get(api + "?" + titleParams);
    pages = (titleData.query && titleData.query.pages) || [];
  }
  return pages.map(page => {
    const read = safeUrl(page.fullurl, [host]);
    return {
      id: "ws:" + host + ":" + page.pageid, title: clean(page.title) || "Без названия",
      author: author || "", year: null, source, language: host === "uk.wikisource.org" ? "uk" : "ru", description: clean(page.extract),
      downloadUrl: null, importSource: { host, pageid: page.pageid }, readUrl: read, recordUrl: read, kind: "full",
      accessNote: "Полный текст можно добавить на полку. Викитека публикует произведения в общественном достоянии или под свободными лицензиями; проверь применимость прав в своей стране. Источник и авторство сохраняются в книге."
    };
  }).filter(item => item.title && item.readUrl);
}
async function previewGutenberg(req, res) {
  let url;
  try { url = new URL(String(req.body?.url || "")); }
  catch (_) { return json(res, 400, { error: "Некорректная ссылка на фрагмент." }); }
  if (!safeGutenbergFile(url.href) || !/\.html?$/i.test(url.pathname)) return json(res, 403, { error: "Ознакомительный фрагмент недоступен." });
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url.href, { signal: controller.signal, headers: { Accept: "text/html" } });
    if (!response.ok) throw new Error("Источник вернул HTTP " + response.status + ".");
    const html = (await response.text()).slice(0, 2 * 1024 * 1024);
    const text = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<\/(p|div|h[1-6]|br|li|section)>/gi, "\n\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&")
      .replace(/&quot;|&#34;/gi, '"').replace(/&#39;|&apos;/gi, "'")
      .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
      .replace(/[ \t]+/g, " ").replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n").trim().slice(0, 2200);
    if (text.length < 100) return json(res, 422, { error: "Ознакомительный фрагмент не найден." });
    return json(res, 200, { text: text + "\n\n…" });
  } catch (error) {
    return json(res, 502, { error: error && error.name === "AbortError" ? "Источник не ответил вовремя." : String(error.message || "Не удалось получить фрагмент.") });
  } finally { clearTimeout(timer); }
}
async function importWikisource(req, res) {
  const host = String(req.body?.host || "");
  const pageid = Number(req.body?.pageid);
  if (!["ru.wikisource.org", "uk.wikisource.org"].includes(host) || !Number.isSafeInteger(pageid) || pageid <= 0) return json(res, 400, { error: "Некорректная страница Викитеки." });
  const params = new URLSearchParams({ action: "parse", pageid: String(pageid), prop: "text|displaytitle", disableeditsection: "1", disablelimitreport: "1", format: "json", formatversion: "2" });
  try {
    const data = await get("https://" + host + "/w/api.php?" + params);
    const parsed = data.parse, html = parsed && parsed.text;
    if (!parsed || typeof html !== "string" || html.length < 500) return json(res, 422, { error: "На странице не найден полный текст произведения." });
    if (html.length > 4 * 1024 * 1024) return json(res, 413, { error: "Текст слишком большой для импорта." });
    return json(res, 200, { title: clean(parsed.displaytitle || parsed.title, 240), html, source: "https://" + host + "/wiki/" + encodeURIComponent(String(parsed.title || "")), license: "Общественное достояние или свободная лицензия (проверьте условия конкретного произведения)." });
  } catch (error) { return json(res, 502, { error: "Не удалось получить полный текст из Викитеки: " + String(error.message || "ошибка источника") }); }
}
async function downloadFile(req, res) {
  let url;
  try { url = new URL(String(req.body?.url || "")); }
  catch (_) { return json(res, 400, { error: "Некорректная ссылка на файл." }); }
  if (!safeGutenbergFile(url.href)) return json(res, 403, { error: "Разрешены только опубликованные файлы Project Gutenberg." });
  const start = Number.isSafeInteger(req.body?.start) && req.body.start >= 0 ? req.body.start : 0;
  const end = Math.min(start + CHUNK_BYTES - 1, Number.isSafeInteger(req.body?.end) && req.body.end >= start ? req.body.end : start + CHUNK_BYTES - 1);
  if (start >= MAX_FILE_BYTES) return json(res, 413, { error: "Файл превышает лимит 20 МБ." });
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
  try {
    let response, current = url;
    for (let i = 0; i <= 3; i++) {
      response = await fetch(current.href, { redirect: "manual", signal: controller.signal, headers: { Range: "bytes=" + start + "-" + end } });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get("location");
      if (!location) throw new Error("Источник вернул пустое перенаправление.");
      current = new URL(location, current);
      if (!safeGutenbergFile(current.href)) throw new Error("Перенаправление за пределы разрешённых файлов Gutenberg остановлено.");
    }
    if (!response.ok && response.status !== 206) throw new Error("Источник вернул HTTP " + response.status + ".");
    const reader = response.body && response.body.getReader ? response.body.getReader() : null;
    const chunks = []; let size = 0;
    if (reader) {
      while (true) {
        const part = await reader.read(); if (part.done) break;
        size += part.value.byteLength;
        const limit = response.status === 206 ? CHUNK_BYTES : 4 * 1024 * 1024;
        if (size > limit) { await reader.cancel(); throw new Error("Источник не поддерживает безопасную загрузку файла частями."); }
        chunks.push(part.value);
      }
    } else {
      const bytes = new Uint8Array(await response.arrayBuffer()); size = bytes.byteLength;
      if (size > 4 * 1024 * 1024) throw new Error("Источник не поддерживает безопасную загрузку файла частями.");
      chunks.push(bytes);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    let total = null, actualStart = start;
    const contentRange = response.headers.get("content-range") || "";
    if (contentRange) {
      const match = contentRange.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
      if (!match) throw new Error("Источник вернул некорректный диапазон файла.");
      actualStart = Number(match[1]); total = Number(match[3]);
      if (actualStart !== start || Number(match[2]) - actualStart + 1 !== size) throw new Error("Получен неполный фрагмент файла.");
    } else if (response.status === 200) {
      if (start !== 0) throw new Error("Источник не поддерживает продолжение загрузки частями.");
      total = size;
    }
    if (total !== null && total > MAX_FILE_BYTES) throw new Error("Файл превышает лимит 20 МБ.");
    res.statusCode = response.status === 206 ? 206 : 200;
    res.setHeader("Content-Type", response.headers.get("content-type") || "application/octet-stream");
    res.setHeader("Content-Length", String(size));
    res.setHeader("X-File-Start", String(actualStart));
    if (total !== null) res.setHeader("X-File-Size", String(total));
    res.setHeader("X-File-Done", String(total !== null && actualStart + size >= total));
    res.setHeader("Cache-Control", "no-store");
    res.end(Buffer.from(bytes));
  } catch (error) {
    json(res, 502, { error: error && error.name === "AbortError" ? "Загрузка не успела завершиться." : String(error.message || "Не удалось получить файл.") });
  } finally { clearTimeout(timer); }
}
async function handler(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return json(res, 405, { error: "Method not allowed" }); }
  if (req.body?.action === "preview") return previewGutenberg(req, res);
  if (req.body?.action === "import-wikisource") return importWikisource(req, res);
  if (req.body?.action === "download") return downloadFile(req, res);
  const author = clean(req.body?.author, 180), title = clean(req.body?.title, 240);
  if (!author && !title) return json(res, 400, { error: "Укажите автора или название книги." });
  const authorVariants = author ? [...new Set([author, transliterateAuthor(author)].filter(Boolean))] : [""];
  const searchVariants = fn => Promise.all(authorVariants.map(value => fn(value, title))).then(groups => groups.flat());
  const tasks = [
    ["Google Books", () => searchVariants(googleBooks)],
    ["Internet Archive", () => searchVariants(internetArchive)],
    ["Library of Congress", () => searchVariants(locBooks)],
    ["Project Gutenberg", () => searchVariants(gutenberg)],
    ["Libruk", () => librukAuthor(author, title)],
    ["УкрЛіб", async () => [catalogSearchShortcut("УкрЛіб", "https://www.ukrlib.com.ua/search.php", author, title)]],
    ["Lib.ru", async () => [catalogSearchShortcut("Lib.ru", "https://lib.ru/TitleSearch", author, title)]],
    ["Беринда", async () => [catalogSearchShortcut("Беринда", "https://berynda.org/search", author, title)]],
    ["Lib in UA", async () => [catalogSearchShortcut("Lib in UA", "https://lib.in.ua/", author, title)]],
    ["Викитека (рус.)", () => wikisource("ru.wikisource.org", "Викитека", author, title)],
    ["Вікіджерела", () => wikisource("uk.wikisource.org", "Вікіджерела", author, title)]
  ];  const settled = await Promise.allSettled(tasks.map(task => task[1]()));
  const results = [], sources = [];
  settled.forEach((result, index) => {
    if (result.status === "fulfilled") { results.push(...result.value); sources.push({ name: tasks[index][0], ok: true, count: result.value.length }); }
    else sources.push({ name: tasks[index][0], ok: false, error: String(result.reason?.message || "Источник временно недоступен").slice(0, 160) });
  });
  // Search must match the requested metadata field, never arbitrary book text.
  // Every word in the query must occur in the corresponding catalog field.
  const normalizeSearch = value => normalizeQuery(value);
  const transliterationVariants = value => {
    const map = {
      а:["a"], б:["b"], в:["v"], г:["g","h"], ґ:["g"], д:["d"], е:["e","ye"],
      ё:["yo","e"], ж:["zh"], з:["z"], и:["i","y"], і:["i"], ї:["yi","i"],
      й:["y","i"], к:["k"], л:["l"], м:["m"], н:["n"], о:["o"], п:["p"],
      р:["r"], с:["s"], т:["t"], у:["u"], ф:["f"], х:["kh","h"], ц:["ts"],
      ч:["ch"], ш:["sh"], щ:["shch"], ъ:[""], ы:["y"], ь:[""], э:["e"],
      ю:["yu","iu"], я:["ya","ia"], є:["ye","ie"]
    };
    let variants = [""];
    for (const char of String(value || "").toLocaleLowerCase()) {
      const choices = map[char] || [char];
      variants = variants.flatMap(prefix => choices.map(choice => prefix + choice)).slice(0, 128);
    }
    return [...new Set(variants.map(normalizeSearch).filter(Boolean))];
  };
  const containsAllTerms = (field, query) => {
    const haystack = normalizeSearch(field);
    const haystackLatin = normalizeSearch(haystack);
    const terms = normalizeSearch(query).split(/\s+/).filter(Boolean);
    const latinVariants = transliterationVariants(query).map(value => value.split(/\s+/).filter(Boolean));
    const fuzzyMatch = (term, text) => text.split(/\s+/).some(word => {
      if (word.includes(term) || term.includes(word)) return true;
      if (Math.abs(word.length - term.length) > 1 || Math.min(word.length, term.length) < 5) return false;
      let i = 0, j = 0, edits = 0;
      while (i < word.length && j < term.length) {
        if (word[i] === term[j]) { i++; j++; continue; }
        if (++edits > 1) return false;
        if (word.length > term.length) i++;
        else if (term.length > word.length) j++;
        else { i++; j++; }
      }
      return edits + (i < word.length || j < term.length ? 1 : 0) <= 1;
    });
    return !!haystack && terms.length > 0 && (
      terms.every(term => fuzzyMatch(term, haystack)) ||
      latinVariants.some(variant => variant.length > 0 && variant.every(term => fuzzyMatch(term, haystackLatin)))
    );
  };
  const seen = new Set();
  const unique = results.filter(item => {
    if (author && !containsAllTerms(item.author, author)) return false;
    if (title && !containsAllTerms(item.title, title)) return false;
    const key = (item.source + "|" + item.title + "|" + item.author).toLocaleLowerCase();
    if (seen.has(key)) return false; seen.add(key); return true;
  });
  const languageRank = value => {
    const lang = String(value || "").toLocaleLowerCase().split(/[-_]/)[0];
    if (lang === "uk" || lang === "ukr" || lang === "ua") return 0;
    if (lang === "ru" || lang === "rus") return 1;
    if (lang === "en" || lang === "eng") return 2;
    return 3;
  };
  unique.sort((a, b) => languageRank(a.language) - languageRank(b.language));
  return json(res, 200, { results: unique.slice(0, 30), sources, query: { author, title } });
}


export default async function apiHandler(req, res) {
  try {
    return await handler(req, res);
  } catch (error) {
    console.error("[book-search] Unhandled API error:", error && (error.stack || error.message) || error);
    const message = error && typeof error.message === "string" ? error.message : "Внутренняя ошибка поиска. Попробуйте ещё раз.";
    return json(res, 500, { error: message });
  }
}
