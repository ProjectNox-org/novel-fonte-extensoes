import { CheerioAPI, load as parseHTML } from 'cheerio';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';
import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';

const CHAPTER_FETCH_GAP_MS = 1000;
const CHAPTER_WEBVIEW_HINT =
  'Cloudflare check required: open the chapter in WebView, complete the check, then retry.';
const SITE_WEBVIEW_HINT =
  'Cloudflare check required: open the source in WebView, complete the check, then retry.';
const LOGIN_HINT = 'Logging in through WebView may raise the limit.';
const SITE_MESSAGE_MAX_LENGTH = 300;

// The app's QuickJS runtime only provides a fixed set of @libs modules and
// @libs/pluginError is not one of them. Importing it made the whole plugin
// fail to load with "Module not found" and every listing stayed empty
// (issue #197), so the block detection and error codes live here instead.
const ERROR_MESSAGES = {
  AuthRequired: 'Authentication required. Please log in via WebView.',
  Captcha: 'Captcha error, please open in webview',
  Cloudflare: 'Cloudflare is blocking requests. Try again later.',
  EmptyContent: 'No readable content was found.',
  InvalidResponse: 'Invalid response from source.',
  NetworkError: 'Could not reach site, please try to open in webview.',
  NotFound:
    'Content not found (404), it may have been removed from this source.',
  RateLimited: 'Too many requests (429). Please try again later.',
} as const;

const STATUS_TO_ERROR_CODE: Record<number, string> = {
  401: ERROR_MESSAGES.AuthRequired,
  403: ERROR_MESSAGES.Cloudflare,
  404: ERROR_MESSAGES.NotFound,
  429: ERROR_MESSAGES.RateLimited,
  503: ERROR_MESSAGES.Cloudflare,
};

const CHALLENGE_TITLES = [
  'bot verification',
  'you are being redirected...',
  'un instant...',
  'one moment...',
  'just a moment...',
  'redirecting...',
  'attention required! | cloudflare',
];

function pluginError(code: string, message?: string, status?: number): Error {
  const error = new Error(message || code) as Error & {
    code: string;
    status?: number;
  };
  error.code = code;
  if (status !== undefined) {
    error.status = status;
  }
  return error;
}

function httpPluginError(status: number, message?: string): Error {
  const code = STATUS_TO_ERROR_CODE[status] ?? ERROR_MESSAGES.NetworkError;
  const fallback =
    code === ERROR_MESSAGES.NetworkError && status
      ? `Could not reach site (${status}), please try to open in webview.`
      : code;
  return pluginError(code, message || fallback, status);
}

function hostBase(url?: string): string {
  const match = url?.match(/^https?:\/\/([^/?#]+)/i);
  const host = (match ? match[1] : '').toLowerCase().replace(/^www\./, '');
  if (!host) return '';
  const parts = host.split('.');
  if (parts.length > 1) {
    parts.pop();
  }
  return parts.join('.');
}

function isChallengeBody(
  html: string,
  requestUrl: string,
  responseUrl?: string,
): boolean {
  const reqHost = hostBase(requestUrl);
  const resHost = hostBase(responseUrl);
  if (reqHost && resHost && reqHost !== resHost) {
    return true;
  }
  const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const title = titleMatch ? titleMatch[1].trim().toLowerCase() : '';
  if (!title) return false;
  return (
    CHALLENGE_TITLES.indexOf(title) !== -1 || /\bcloudflare\b/i.test(title)
  );
}

function isAutomatedAccessNotice(text: string): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 1200) return false;
  const mentionsCliScriptBlock =
    /\bcli\s*\/\s*script\b/i.test(normalized) &&
    /\b(?:prohibited|proibida|blocked|bloquead[ao]|forbidden)\b/i.test(
      normalized,
    );
  const mentionsFuckNovelpiaNotice =
    /\bfucknovelpia\b/i.test(normalized) &&
    /\b(?:automated|automatizad[ao]|scraper|scraping|coleta)\b/i.test(
      normalized,
    ) &&
    /\b(?:epub|lnreader|standard browser|navegador padr[ãa]o|reference|refer[êe]ncia)\b/i.test(
      normalized,
    );
  return mentionsCliScriptBlock || mentionsFuckNovelpiaNotice;
}

class FuckNovelpia implements Plugin.PluginBase {
  id = 'FuckNovelpia';
  name = 'FuckNovelpia';
  icon = 'src/en/fucknovelpia/icon.png';
  site = 'https://fucknovelpia.com/';
  version = '1.1.12';
  lastChapterFetchAt = 0;

  // Do not override User-Agent: fetchApi sends the app's native WebView agent
  // so cf_clearance cookies earned in WebView stay valid across retries
  // (issue #2730 / #2988). Only send standard HTML navigation headers.
  private headers = {
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: this.site,
  };

  sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // Space chapter requests by at least 1s. The app already waits 1s after a
  // successful download, so this mainly slows bursts of failed chapter
  // fetches that would otherwise fire immediately and trip Cloudflare sooner.
  // A single read after a pause is not delayed.
  async paceChapterFetch(): Promise<void> {
    const waitMs = this.lastChapterFetchAt + CHAPTER_FETCH_GAP_MS - Date.now();
    if (waitMs > 0) {
      await this.sleep(waitMs);
    }
    this.lastChapterFetchAt = Date.now();
  }

  // The site intermittently swaps in anti-scrape pages (nginx 403, a custom
  // "Blocked" 429 page, or a Cloudflare challenge) whose bodies contain no
  // reader markup. Parsing those silently produced empty chapters/novel lists
  // (issue #2540). Throw a coded error instead. Lists and chapters wait out a
  // 429 once; novel pages do not, see parseNovel.
  //
  // Do not override User-Agent. fetchApi already sends the app's configured
  // agent, the same one WebView uses when the reader solves Cloudflare.
  // A hardcoded desktop agent does not match that cf_clearance cookie, so the
  // site keeps answering 403 after the check succeeds (issue #2730).
  //
  // Cloudflare only challenges chapter.php; the homepage and novel pages load
  // without a check. So "open the plugin in WebView" (which loads the homepage)
  // never earns a cf_clearance cookie. Point readers at the WebView button on
  // the chapter screen instead, which opens the challenged chapter URL. The
  // app's fetch shares WebView's cookie store and user agent, so the retry
  // then goes through until the clearance expires (issue #2988).
  //
  // Do not treat "/cdn-cgi/challenge-platform" in the body as a block: normal
  // pages also load Cloudflare's jsd script from that path. The site's own
  // refusals carry that script too (a bare nginx 403, seen 2026-12-23) and are
  // not a Cloudflare check, so report what the site said instead.
  throwIfBlocked(
    response: Response,
    body: string,
    url: string,
    isChapter: boolean,
  ): void {
    const hint = isChapter ? CHAPTER_WEBVIEW_HINT : SITE_WEBVIEW_HINT;
    const mitigated = (
      response.headers.get('cf-mitigated') || ''
    ).toLowerCase();
    const isRefusal = [403, 429, 503].includes(response.status);
    // Cloudflare's own rate limit page is a 429 with "Cloudflare" in its title,
    // which isChallengeBody would take for a check.
    const isChallengePage =
      response.status === 429
        ? /<title[^>]*>\s*just a moment/i.test(body)
        : isRefusal && isChallengeBody(body, url, response.url);
    if ((mitigated && mitigated !== 'none') || isChallengePage) {
      throw pluginError(ERROR_MESSAGES.Cloudflare, hint, response.status);
    }
    if (!response.ok) {
      throw httpPluginError(
        response.status,
        isRefusal ? this.refusalMessage(response.status, body) : undefined,
      );
    }
    if (isChallengeBody(body, url, response.url)) {
      throw pluginError(ERROR_MESSAGES.Captcha, hint, 403);
    }
    const noticeMessage = this.nekoriNoticeMessage(body);
    if (noticeMessage) {
      throw pluginError(
        ERROR_MESSAGES.InvalidResponse,
        noticeMessage,
        response.status,
      );
    }
  }

  // Clients the site takes for Nekori receive a 200 "[NOTICE] Nekori Is
  // Disabled" page across list, novel and chapter URLs (LNReader issue #3069).
  // The page is built to parse as a one-item list / one-chapter Book, so
  // check its title here and report the site's message directly.
  nekoriNoticeMessage(body: string): string {
    if (!/<title[^>]*>\s*\[NOTICE\]\s*Nekori Is Disabled/i.test(body)) {
      return '';
    }
    const $ = parseHTML(body);
    const summary = $('.hero-summary')
      .first()
      .text()
      .replace(/\s+/g, ' ')
      .trim();
    const text =
      summary ||
      $('h1').first().text().trim() ||
      $('title').first().text().trim();
    return text ? `Site says: "${text}"` : '';
  }

  // The readable text of a page that is not the one we asked for, or '' when it
  // is only a server's stock error page ("403 Forbidden nginx").
  siteMessage(body: string): string {
    const $ = parseHTML(body);
    $(
      'head, script, style, noscript, template, svg, nav, header, footer',
    ).remove();
    // Keep words of neighbouring elements apart.
    $('body *').after(' ');
    const text = $('body').text().replace(/\s+/g, ' ').trim();
    const withoutStockText = text.replace(
      /\b(?:[45]\d\d|error|forbidden|too many requests|service (?:temporarily )?unavailable|nginx(?:\/[\d.]+)?|cloudflare)\b/gi,
      '',
    );
    if (!/[^\s!-/:-@[-`{-~–—]/.test(withoutStockText)) return '';

    const mentionsLimit =
      /\blimit|\b(?:log|sign)(?:ged|ging|ned|ning)?[ -]?in\b/i;
    // Being rate limited for a moment has nothing to do with the reader's account.
    const hint = mentionsLimit.test(text.replace(/\brate[ -]?limit\w*/gi, ''))
      ? ' ' + LOGIN_HINT
      : '';
    const shortened =
      text.length > SITE_MESSAGE_MAX_LENGTH
        ? text.slice(0, SITE_MESSAGE_MAX_LENGTH).replace(/\s+\S*$/, '') + '…'
        : text;
    return `Site says: "${shortened}"${hint}`;
  }

  refusalMessage(status: number, body: string): string {
    const message = this.siteMessage(body);
    if (message) return message;
    return status === 429
      ? 'FuckNovelpia is getting too many requests (429). Wait a few minutes, then retry.'
      : `FuckNovelpia refused the request (${status}) without giving a reason. Try again later.`;
  }

  async fetchHtml(
    url: string,
    { isChapter = false, retryRateLimit = true } = {},
  ): Promise<string> {
    if (isChapter) {
      await this.paceChapterFetch();
    }
    let response = await fetchApi(url, { headers: this.headers });
    if (response.status === 429 && retryRateLimit) {
      // Its 429s usually omit Retry-After, and Number(null) is 0, so parse it
      // explicitly to keep the fallback wait instead of retrying instantly.
      const retryAfter = parseInt(
        response.headers.get('Retry-After') || '',
        10,
      );
      const waitMs = (isNaN(retryAfter) ? 2 : Math.min(retryAfter, 10)) * 1000;
      await this.sleep(waitMs);
      response = await fetchApi(url, { headers: this.headers });
    }
    const body = await response.text();
    this.throwIfBlocked(response, body, url, isChapter);
    return body;
  }

  // Returns false once the site has silently clamped us past the real last page.
  // The redesign renders <nav class="pager">: the active page is the element
  // with aria-current, and the mobile header states "Page N of TOTAL".
  hasRequestedPage(cheerio: CheerioAPI, requestedPage: number): boolean {
    if (requestedPage <= 1) return true;
    const current = cheerio('nav.pager [aria-current="page"]').first().text();
    const status = cheerio('nav.pager .pager__status').first().text();
    const activePage =
      parseInt(current.trim(), 10) ||
      parseInt(status.replace(/,/g, '').match(/Page\s+(\d+)/i)?.[1] ?? '', 10);
    // No pager at all, or active page doesn't match what we asked for
    // -> the site redirected us (usually back to page 1). Stop here.
    return !isNaN(activePage) && activePage === requestedPage;
  }

  parseNovelsList(cheerio: CheerioAPI): Plugin.NovelItem[] {
    if (cheerio('a[href*="/novel/nekori-disabled"]').length > 0) {
      throw pluginError(
        ERROR_MESSAGES.InvalidResponse,
        cheerio('title').text().trim() || SITE_WEBVIEW_HINT,
        403,
      );
    }
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();
    // Redesign: <li class="book"><a href="/novel/slug"><div class="book__cover">
    // <img src="…" alt="">…</div><h3 class="book__title">Title</h3>. The cover's
    // alt text is empty now, so the title has to come from the heading.
    cheerio('li.book a[href*="/novel/"]').each((i, el) => {
      const $el = cheerio(el);

      const href = $el.attr('href');
      if (!href) return;

      const path = href.startsWith('/') ? href.slice(1) : href;
      if (seen.has(path)) return;

      const img = $el.find('img').attr('src');
      const title =
        $el.find('h3.book__title').text().trim() ||
        $el.find('img').attr('alt')?.trim() ||
        '';

      seen.add(path);
      novels.push({
        path,
        name: title,
        cover: img,
      });
    });

    return novels;
  }

  async parseLatestUpdates() {
    const link = this.site + 'updates.php';
    const html = await this.fetchHtml(link);
    const loadedCheerio = parseHTML(html);
    if (loadedCheerio('a[href*="/novel/nekori-disabled"]').length > 0) {
      throw pluginError(
        ERROR_MESSAGES.InvalidResponse,
        loadedCheerio('title').text().trim() || SITE_WEBVIEW_HINT,
        403,
      );
    }
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    // Redesign: updates are table rows now —
    // <tr><th class="rt-series"><a class="rt-series__link" href="/novel/slug">
    // <img class="rt-thumb" …><span class="rt-title">Title</span>.
    loadedCheerio('tr th.rt-series a.rt-series__link').each((i, el) => {
      const $el = loadedCheerio(el);
      const href = $el.attr('href');
      if (!href || !href.includes('/novel/')) return;

      const path = href.startsWith('/') ? href.slice(1) : href;
      if (seen.has(path)) return;

      const name =
        $el.find('.rt-title').first().text().trim() ||
        $el.find('img').attr('alt')?.trim() ||
        '';

      seen.add(path);
      novels.push({
        path,
        name,
        cover: $el.find('img').attr('src'),
      });
    });

    return novels;
  }

  async popularNovels(
    page: number,
    {
      showLatestNovels,
      filters,
    }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    if (showLatestNovels) {
      return this.parseLatestUpdates();
    }

    const params = new URLSearchParams();

    params.set('q', '');
    params.set('sort', filters.sort.value);

    // Search metadata filters (appears all the time)
    for (const key of [
      'author',
      'uploader',
      'translator_group',
      'country',
      'year_from',
      'year_to',
    ] as const) {
      params.set(key, filters[key].value);
    }

    params.set('status', filters.status.value);
    params.set('language', filters.lang.value);
    params.set('read_only', filters.read_only.value);

    if (filters.has_images?.value) {
      params.set('has_images', '1');
    }

    // Genre filters
    params.set('genre_mode', filters.genres_include_operator.value);
    for (const value of filters.genres?.value?.include ?? []) {
      params.append('genres_include[]', value);
    }
    for (const value of filters.genres?.value?.exclude ?? []) {
      params.append('genres_exclude[]', value);
    }

    // Tag filters
    params.set('tag_mode', filters.tags_include_operator.value);
    for (const value of filters.tags?.value?.include ?? []) {
      params.append('tags_include[]', value);
    }
    for (const value of filters.tags?.value?.exclude ?? []) {
      params.append('tags_exclude[]', value);
    }

    if (page > 1) {
      params.set('page', String(page));
    }

    const link = this.site + 'search.php?' + params.toString();

    const body = await this.fetchHtml(link);

    const loadedCheerio = parseHTML(body);

    if (!this.hasRequestedPage(loadedCheerio, page)) return [];
    return this.parseNovelsList(loadedCheerio);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    // The site limits how many novels a reader may open per day (issue #3054),
    // so never spend a second view on an automatic retry.
    const body = await this.fetchHtml(this.site + novelPath, {
      retryRateLimit: false,
    });

    const loadedCheerio = parseHTML(body);

    const novelInfo = loadedCheerio(
      'script[type="application/ld+json"]',
    ).text();

    let parsed: {
      '@type'?: string;
      name?: string;
      image?: string | { url?: string };
      description?: string;
      author?: { name?: string } | { name?: string }[];
      genre?: string | string[];
    } = {};
    try {
      const raw = JSON.parse(novelInfo);
      // The redesign ships an @graph whose Book node carries the metadata;
      // older pages had the Book at the root, so both shapes are accepted.
      const nodes: (typeof parsed)[] = Array.isArray(raw?.['@graph'])
        ? raw['@graph']
        : [raw];
      parsed = nodes.find(node => node?.['@type'] === 'Book') ?? nodes[0] ?? {};
    } catch {
      // JSON-LD missing or malformed — fields will fall back to defaults
    }

    // A 200 page without any novel markup is a notice from the site. Returning
    // it as a novel would let the app save an "Untitled" entry.
    if (
      parsed['@type'] !== 'Book' &&
      !loadedCheerio(
        'ol.ch-list, .novel-meta-line, .novel-tags, #chapter-list, .hero-summary, .info-list, .status-badge, .genre-pill',
      ).length
    ) {
      throw pluginError(
        ERROR_MESSAGES.InvalidResponse,
        this.siteMessage(body) ||
          'FuckNovelpia sent a page without novel details. Open the novel in WebView to see it.',
        200,
      );
    }

    const name = parsed.name || loadedCheerio('h1').text().trim();
    const cover =
      typeof parsed.image === 'string' ? parsed.image : parsed.image?.url;
    const summary =
      parsed.description || loadedCheerio('.hero-summary').text().trim();
    let author = [parsed.author]
      .flat()
      .map(a => a?.name)
      .filter(Boolean)
      .join(', ');
    if (!author) {
      author = loadedCheerio('.info-list li')
        .first()
        .text()
        .replace(/^Author:\s*/i, '')
        .trim();
    }

    let genres = (Array.isArray(parsed.genre) ? parsed.genre : [parsed.genre])
      .filter((genre): genre is string => Boolean(genre))
      .join(',');
    if (!genres) {
      // The redesign lists genres as tag links under the hero.
      genres = loadedCheerio('.novel-tags a, .genre-pill')
        .map((_, el) => loadedCheerio(el).text().trim())
        .get()
        .filter(Boolean)
        .join(',');
    }

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name: name || 'Untitled',
      cover,
      summary,
      author,
      genres,
      chapters: [],
    };

    // The status badge became one of the hero metadata chips.
    const rawStatus =
      loadedCheerio('.novel-meta-line li')
        .map((_, el) => loadedCheerio(el).text().trim())
        .get()
        .find(text => /^(ongoing|completed|hiatus|dropped)$/i.test(text)) ?? '';
    const statusMap: Record<string, string | undefined> = {
      ongoing: NovelStatus.Ongoing,
      completed: NovelStatus.Completed,
      hiatus: NovelStatus.OnHiatus,
      dropped: NovelStatus.Cancelled,
    };
    novel.status = statusMap[rawStatus.toLowerCase()] || NovelStatus.Unknown;

    const chapters: Plugin.ChapterItem[] = [];
    // Redesign: <ol class="ch-list"><li data-ch="3818"><a href=
    // "/chapter.php?hash=…&ch=3818" data-ch-num="3818"><span class="ch-list__lbl">
    // Chapter 3818</span></a></li>. The hash keeps saved chapter paths valid.
    loadedCheerio('ol.ch-list li[data-ch] a[href*="chapter.php"]').each(
      (i, el) => {
        const $el = loadedCheerio(el);
        const href = ($el.attr('href') || '').trim();
        const path = href.startsWith('/') ? href.slice(1) : href;
        const name = $el.find('.ch-list__lbl').text().trim();
        if (!path || !name) return;

        const number = Number(
          $el.attr('data-ch-num') ?? $el.closest('li').attr('data-ch') ?? NaN,
        );
        const chapter: Plugin.ChapterItem = {
          name:
            name +
            ($el.find('.ch-list__flag, .low-tag').length ? ' [IMG]' : ''),
          path,
        };
        if (Number.isFinite(number)) chapter.chapterNumber = number;

        chapters.push(chapter);
      },
    );

    // Chapters on the novel page are already listed oldest -> newest.
    novel.chapters = chapters;

    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const body = await this.fetchHtml(this.site + chapterPath, {
      isChapter: true,
    });
    const $ = parseHTML(body);

    // The reader markup was renamed in the redesign and chapter.php sits behind
    // a Cloudflare managed challenge, so the container is looked up by trying
    // the known wrappers instead of trusting a single class name.
    // Dedicated reader wrappers accept short and image-only chapters (after
    // stripping nav/scripts/styles); generic fallbacks require substantial text
    // or images to avoid treating an error/banner container as a chapter.
    const candidates: { selector: string; minText: number }[] = [
      { selector: '.reader', minText: 0 },
      { selector: '#chapter-content', minText: 0 },
      { selector: '.chapter-content', minText: 0 },
      { selector: '.chapter-body', minText: 0 },
      { selector: 'article.chapter', minText: 0 },
      { selector: '#content', minText: 200 },
      { selector: 'main article', minText: 200 },
    ];
    let chapter = $();
    for (const { selector, minText } of candidates) {
      const found = $(selector).first();
      if (!found.length) continue;
      found.find('.reader-nav').remove();
      found.find('script').remove();
      found.find('style').remove();
      const textLen = found.text().trim().length;
      const hasImages = found.find('img').length > 0;
      if (hasImages || (textLen > 0 && textLen >= minText)) {
        chapter = found;
        break;
      }
    }

    // A 200 without reader markup is a changed/blocked page, not an empty
    // chapter — never report a false empty-success. Image-only chapters are
    // valid and must not be treated as empty.
    if (!chapter.length) {
      if (isAutomatedAccessNotice($('body').text())) {
        const siteMsg = this.siteMessage(body);
        throw pluginError(
          ERROR_MESSAGES.InvalidResponse,
          siteMsg ? `${siteMsg} ${CHAPTER_WEBVIEW_HINT}` : CHAPTER_WEBVIEW_HINT,
          403,
        );
      }
      throw pluginError(ERROR_MESSAGES.EmptyContent, CHAPTER_WEBVIEW_HINT);
    }

    const chapterText = chapter.text().trim();
    const hasImages = chapter.find('img').length > 0;
    if (!chapterText && !hasImages) {
      throw pluginError(ERROR_MESSAGES.EmptyContent, CHAPTER_WEBVIEW_HINT);
    }
    if (!hasImages && isAutomatedAccessNotice(chapterText)) {
      const siteMsg = this.siteMessage(body);
      throw pluginError(
        ERROR_MESSAGES.InvalidResponse,
        siteMsg ? `${siteMsg} ${CHAPTER_WEBVIEW_HINT}` : CHAPTER_WEBVIEW_HINT,
        403,
      );
    }
    const html = chapter.html()?.replace(/&nbsp;/g, ' ') ?? '';
    return html;
  }

  async searchNovels(
    searchTerm: string,
    page: number,
  ): Promise<Plugin.NovelItem[]> {
    const params = new URLSearchParams();

    params.set('q', searchTerm);
    params.set('author', '');
    params.set('uploader', '');
    params.set('translator_group', '');
    params.set('country', '');
    params.set('year_from', '');
    params.set('year_to', '');
    params.set('status', '');
    params.set('language', '');
    params.set('read_only', 'any');
    params.set('sort', 'newest');
    params.set('tag_mode', 'AND');
    params.set('genre_mode', 'AND');

    if (page > 1) {
      params.set('page', String(page));
    }

    const link = this.site + 'search.php?' + params.toString();

    const body = await this.fetchHtml(link);
    const loadedCheerio = parseHTML(body);

    if (!this.hasRequestedPage(loadedCheerio, page)) return [];
    return this.parseNovelsList(loadedCheerio);
  }

  filters = {
    sort: {
      label: 'Sort',
      value: 'newest',
      options: [
        { label: 'Newest', value: 'newest' },
        { label: 'Popular', value: 'popular' },
        { label: 'Oldest', value: 'oldest' },
        { label: 'Title A-Z', value: 'title' },
        { label: 'Year (Descending)', value: 'year_desc' },
        { label: 'Year (Ascending)', value: 'year_asc' },
      ],
      type: FilterTypes.Picker,
    },
    status: {
      label: 'Status',
      value: '',
      options: [
        { label: 'Any', value: '' },
        { label: 'Ongoing', value: 'ongoing' },
        { label: 'Completed', value: 'completed' },
        { label: 'Hiatus', value: 'hiatus' },
        { label: 'Dropped', value: 'dropped' },
      ],
      type: FilterTypes.Picker,
    },
    lang: {
      label: 'Language',
      value: '',
      options: [
        { label: 'Any', value: '' },
        { label: 'EN', value: 'en' },
        { label: 'ES', value: 'es' },
        { label: 'KO', value: 'ko' },
        { label: 'JA', value: 'ja' },
        { label: 'ZH', value: 'zh' },
      ],
      type: FilterTypes.Picker,
    },
    has_images: {
      label: 'Image Chapters',
      value: false,
      type: FilterTypes.Switch,
    },
    read_only: {
      label: 'Read Mode',
      value: 'any',
      options: [
        { label: 'Any', value: 'any' },
        { label: 'Read Only', value: 'yes' },
        { label: 'Downloadable', value: 'no' },
      ],
      type: FilterTypes.Picker,
    },
    genres_include_operator: {
      label: 'Include Genres',
      value: 'and',
      options: [
        { label: 'AND', value: 'and' },
        { label: 'OR', value: 'or' },
      ],
      type: FilterTypes.Picker,
    },
    genres: {
      label: 'Genres',
      value: {
        include: [],
        exclude: [],
      },
      options: [
        { label: 'Academy', value: '1' },
        { label: 'Action', value: '2' },
        { label: 'Adventure', value: '3' },
        { label: 'Fantasy', value: '4' },
        { label: 'Horror', value: '5' },
        { label: 'Mystery', value: '6' },
        { label: 'Romance', value: '7' },
        { label: 'School', value: '8' },
        { label: 'Martial', value: '9' },
        { label: 'Smut', value: '10' },
        { label: 'Adult', value: '11' },
        { label: 'Harem', value: '12' },
        { label: 'Historical', value: '13' },
        { label: 'Sci-Fi', value: '14' },
        { label: 'Slice of Life', value: '15' },
        { label: 'Sports', value: '16' },
        { label: 'Uncategorized', value: '17' },
      ],
      type: FilterTypes.ExcludableCheckboxGroup,
    },
    tags_include_operator: {
      label: 'Include Tags',
      value: 'and',
      options: [
        { label: 'AND', value: 'and' },
        { label: 'OR', value: 'or' },
      ],
      type: FilterTypes.Picker,
    },
    tags: {
      label: 'Tags',
      value: {
        include: [],
        exclude: [],
      },
      options: [
        { label: '583', value: '583' },
        { label: '600', value: '600' },
        { label: '606', value: '606' },
        { label: '621', value: '621' },
        { label: '644', value: '644' },
        { label: 'Academy Setting', value: 'academy setting' },
        { label: 'Adventurer Guild', value: 'adventurer guild' },
        { label: 'Age Gap', value: 'age gap' },
        { label: 'AI', value: 'ai' },
        { label: 'Alchemy', value: 'alchemy' },
        { label: 'Aliens', value: 'aliens' },
        { label: 'Alternate History', value: 'alternate history' },
        { label: 'Androids', value: 'androids' },
        { label: 'Angels', value: 'angels' },
        { label: 'Anti-Hero', value: 'anti-hero' },
        { label: 'Apocalypse System', value: 'apocalypse system' },
        { label: 'Army Building', value: 'army building' },
        { label: 'Arranged Marriage', value: 'arranged marriage' },
        { label: 'Artifact User', value: 'artifact user' },
        { label: 'Assassin', value: 'assassin' },
        { label: 'Awakening', value: 'awakening' },
        { label: 'Bad Girl', value: 'bad girl' },
        { label: 'Battle Heavy', value: 'battle heavy' },
        { label: 'Beast Taming', value: 'beast taming' },
        { label: 'Beastfolk', value: 'beastfolk' },
        { label: 'Berserker', value: 'berserker' },
        { label: 'Betrayal', value: 'betrayal' },
        { label: 'Bisexual Protagonist', value: 'bisexual protagonist' },
        { label: 'Blackmail', value: 'blackmail' },
        { label: 'Blood Magic', value: 'blood magic' },
        { label: 'Body Horror', value: 'body horror' },
        { label: 'Brainwashing', value: 'brainwashing' },
        { label: 'Breakup', value: 'breakup' },
        { label: 'Broken Protagonist', value: 'broken protagonist' },
        { label: 'Bureaucracy', value: 'bureaucracy' },
        { label: 'Cat Girl', value: 'cat girl' },
        { label: 'Cheat Ability', value: 'cheat ability' },
        { label: 'Childhood Friends', value: 'childhood friends' },
        { label: 'Chosen One', value: 'chosen one' },
        { label: 'Church', value: 'church' },
        { label: 'City Building', value: 'city building' },
        { label: 'Class System', value: 'class system' },
        { label: 'Cold Protagonist', value: 'cold protagonist' },
        { label: 'Comedy', value: 'comedy' },
        { label: 'Conspiracy', value: 'conspiracy' },
        { label: 'Contract Marriage', value: 'contract marriage' },
        { label: 'Cooking', value: 'cooking' },
        { label: 'Corporate War', value: 'corporate war' },
        { label: 'Corruption', value: 'corruption' },
        { label: 'Courtroom', value: 'courtroom' },
        { label: 'Crafting', value: 'crafting' },
        { label: 'Crime', value: 'crime' },
        { label: 'Criminal Organization', value: 'criminal organization' },
        { label: 'Cult', value: 'cult' },
        { label: 'Cultivation', value: 'cultivation' },
        { label: 'Cursed Power', value: 'cursed power' },
        { label: 'Cyberpunk', value: 'cyberpunk' },
        { label: 'Daily Life', value: 'daily life' },
        { label: 'Dark Fantasy', value: 'dark fantasy' },
        { label: 'Dark Magic', value: 'dark magic' },
        { label: 'Demon Lord', value: 'demon lord' },
        { label: 'Demon Powers', value: 'demon powers' },
        { label: 'Demon Protagonist', value: 'demon protagonist' },
        { label: 'Demons', value: 'demons' },
        { label: 'Depression', value: 'depression' },
        { label: 'Detective', value: 'detective' },
        { label: 'Detective Setting', value: 'detective setting' },
        { label: 'Diplomacy', value: 'diplomacy' },
        { label: 'Divine Powers', value: 'divine powers' },
        { label: 'Domestic Life', value: 'domestic life' },
        { label: 'Dragon Protagonist', value: 'dragon protagonist' },
        { label: 'Dragonkin', value: 'dragonkin' },
        { label: 'Dungeon', value: 'dungeon' },
        { label: 'Dungeon World', value: 'dungeon world' },
        { label: 'Dwarves', value: 'dwarves' },
        { label: 'Dystopia', value: 'dystopia' },
        { label: 'Economy', value: 'economy' },
        { label: 'Elemental Magic', value: 'elemental magic' },
        { label: 'Elves', value: 'elves' },
        { label: 'Empire Building', value: 'empire building' },
        { label: 'Enemies To Lovers', value: 'enemies to lovers' },
        { label: 'Erotic', value: 'erotic' },
        { label: 'Experiments', value: 'experiments' },
        { label: 'Explicit Sex', value: 'explicit sex' },
        { label: 'Fake Dating', value: 'fake dating' },
        { label: 'Family Drama', value: 'family drama' },
        { label: 'Farming', value: 'farming' },
        { label: 'Female Protagonist', value: 'female protagonist' },
        { label: 'Forbidden Love', value: 'forbidden love' },
        { label: 'Forbidden Magic', value: 'forbidden magic' },
        { label: 'Forensics', value: 'forensics' },
        { label: 'Found Family', value: 'found family' },
        { label: 'Fox Girl', value: 'fox girl' },
        { label: 'Friends To Lovers', value: 'friends to lovers' },
        { label: 'Game World', value: 'game world' },
        { label: 'Game-Like World', value: 'game-like world' },
        { label: 'Gangs', value: 'gangs' },
        { label: 'Gaslighting', value: 'gaslighting' },
        { label: 'Gender Bender', value: 'gender bender' },
        { label: 'Genetic Engineering', value: 'genetic engineering' },
        { label: 'Genius Protagonist', value: 'genius protagonist' },
        { label: 'Girl', value: 'girl' },
        { label: 'Goblins', value: 'goblins' },
        { label: 'Gods', value: 'gods' },
        { label: 'Gore', value: 'gore' },
        { label: 'Grief', value: 'grief' },
        { label: 'Hacking', value: 'hacking' },
        { label: 'Harem', value: 'harem' },
        { label: 'Healer', value: 'healer' },
        { label: 'Healing Story', value: 'healing story' },
        { label: 'Heist', value: 'heist' },
        { label: 'Hero', value: 'hero' },
        { label: 'Historical Setting', value: 'historical setting' },
        { label: 'Holy Magic', value: 'holy magic' },
        { label: 'Horror Elements', value: 'horror elements' },
        { label: 'Hypnosis', value: 'hypnosis' },
        { label: 'Imperial Court', value: 'imperial court' },
        { label: 'Investigation', value: 'investigation' },
        { label: 'Isekai', value: 'isekai' },
        { label: 'Kemonomimi', value: 'kemonomimi' },
        { label: 'Kidnapping', value: 'kidnapping' },
        { label: 'Kind Protagonist', value: 'kind protagonist' },
        { label: 'Kingdom Building', value: 'kingdom building' },
        { label: 'Kingdom Setting', value: 'kingdom setting' },
        { label: 'Leadership', value: 'leadership' },
        { label: 'Leveling', value: 'leveling' },
        { label: 'LitRPG', value: 'litrpg' },
        { label: 'Love Triangle', value: 'love triangle' },
        { label: 'Madness', value: 'madness' },
        { label: 'Mafia', value: 'mafia' },
        { label: 'Mage Protagonist', value: 'mage protagonist' },
        { label: 'Magic', value: 'magic' },
        { label: 'Male Protagonist', value: 'male protagonist' },
        { label: 'Management', value: 'management' },
        { label: 'Manipulation', value: 'manipulation' },
        { label: 'Marriage', value: 'marriage' },
        { label: 'Martial Arts', value: 'martial arts' },
        { label: 'Mastermind Protagonist', value: 'mastermind protagonist' },
        { label: 'Mecha', value: 'mecha' },
        { label: 'Medieval Fantasy', value: 'medieval fantasy' },
        { label: 'Mental Breakdown', value: 'mental breakdown' },
        { label: 'Mercenaries', value: 'mercenaries' },
        { label: 'Merchant Life', value: 'merchant life' },
        { label: 'Military', value: 'military' },
        { label: 'Military Setting', value: 'military setting' },
        { label: 'Mind Break', value: 'mind break' },
        { label: 'Modern World', value: 'modern world' },
        { label: 'Monster Girls', value: 'monster girls' },
        { label: 'Monster Protagonist', value: 'monster protagonist' },
        { label: 'Moral Dilemmas', value: 'moral dilemmas' },
        {
          label: 'Morally Gray Protagonist',
          value: 'morally gray protagonist',
        },
        { label: 'Multiple Protagonists', value: 'multiple protagonists' },
        { label: 'Mystery', value: 'mystery' },
        { label: 'Naive Protagonist', value: 'naive protagonist' },
        { label: 'Necromancy', value: 'necromancy' },
        { label: 'Negotiation', value: 'negotiation' },
        { label: 'Nobles', value: 'nobles' },
        { label: 'Non-Consensual', value: 'non-consensual' },
        { label: 'Non-Human Protagonist', value: 'non-human protagonist' },
        { label: 'NTR', value: 'ntr' },
        { label: 'Obsession', value: 'obsession' },
        { label: 'Obsessive Love', value: 'obsessive love' },
        { label: 'Orcs', value: 'orcs' },
        { label: 'Orphan Protagonist', value: 'orphan protagonist' },
        { label: 'Overpowered Protagonist', value: 'overpowered protagonist' },
        { label: 'Parallel World', value: 'parallel world' },
        { label: 'Parody', value: 'parody' },
        { label: 'Police', value: 'police' },
        { label: 'Political Intrigue', value: 'political intrigue' },
        { label: 'Political Marriage', value: 'political marriage' },
        { label: 'Politics', value: 'politics' },
        { label: 'Polyamory', value: 'polyamory' },
        { label: 'Possessive Love', value: 'possessive love' },
        { label: 'Post-Apocalyptic', value: 'post-apocalyptic' },
        { label: 'Prince Protagonist', value: 'prince protagonist' },
        { label: 'Princess Protagonist', value: 'princess protagonist' },
        { label: 'Progression Fantasy', value: 'progression fantasy' },
        { label: 'Prostitution', value: 'prostitution' },
        { label: 'Prostitution Arc', value: 'prostitution arc' },
        { label: 'Psychological', value: 'psychological' },
        { label: 'Rape', value: 'rape' },
        { label: 'Rebels', value: 'rebels' },
        { label: 'Reconciliation', value: 'reconciliation' },
        { label: 'Redemption', value: 'redemption' },
        { label: 'Regression', value: 'regression' },
        { label: 'Reincarnated Villainess', value: 'reincarnated villainess' },
        { label: 'Reincarnation', value: 'reincarnation' },
        { label: 'Revenge', value: 'revenge' },
        { label: 'Revenge Driven', value: 'revenge driven' },
        { label: 'Reverse Harem', value: 'reverse harem' },
        { label: 'Romance', value: 'romance' },
        { label: 'Royalty', value: 'royalty' },
        { label: 'Ruthless Protagonist', value: 'ruthless protagonist' },
        { label: 'Saintess Protagonist', value: 'saintess protagonist' },
        { label: 'Satire', value: 'satire' },
        { label: 'Scheming', value: 'scheming' },
        { label: 'School Setting', value: 'school setting' },
        { label: 'Sci-Fi', value: 'sci-fi' },
        { label: 'Sci-Fi Setting', value: 'sci-fi setting' },
        { label: 'Second Chance', value: 'second chance' },
        { label: 'Secret Organization', value: 'secret organization' },
        { label: 'Serial Killer', value: 'serial killer' },
        { label: 'Sex Slavery', value: 'sex slavery' },
        { label: 'Sex Work', value: 'sex work' },
        { label: 'Shop Owner', value: 'shop owner' },
        { label: 'Simulation', value: 'simulation' },
        { label: 'Skill System', value: 'skill system' },
        { label: 'Slave Heroine', value: 'slave heroine' },
        { label: 'Slice of Life', value: 'slice of life' },
        { label: 'Slime', value: 'slime' },
        { label: 'Slow Burn', value: 'slow burn' },
        { label: 'Smut', value: 'smut' },
        { label: 'Soulmate', value: 'soulmate' },
        { label: 'Space Opera', value: 'space opera' },
        { label: 'Space Travel', value: 'space travel' },
        { label: 'Spider', value: 'spider' },
        { label: 'Spies', value: 'spies' },
        { label: 'Spirits', value: 'spirits' },
        { label: 'Stats Window', value: 'stats window' },
        { label: 'Steampunk', value: 'steampunk' },
        { label: 'Strategy', value: 'strategy' },
        { label: 'Summoner', value: 'summoner' },
        { label: 'Summoning', value: 'summoning' },
        { label: 'Super Soldiers', value: 'super soldiers' },
        { label: 'Superhero Setting', value: 'superhero setting' },
        { label: 'Survival Combat', value: 'survival combat' },
        { label: 'Suspense', value: 'suspense' },
        { label: 'Swordsmanship', value: 'swordsmanship' },
        { label: 'System', value: 'system' },
        { label: 'Tactics', value: 'tactics' },
        { label: 'Talent Growth', value: 'talent growth' },
        { label: 'Thriller', value: 'thriller' },
        { label: 'Time Loop', value: 'time loop' },
        { label: 'Time Travel', value: 'time travel' },
        { label: 'Torture', value: 'torture' },
        { label: 'Tower', value: 'tower' },
        { label: 'Toxic Relationship', value: 'toxic relationship' },
        { label: 'Trade', value: 'trade' },
        { label: 'Tragedy', value: 'tragedy' },
        { label: 'Tragic Protagonist', value: 'tragic protagonist' },
        { label: 'Training Arc', value: 'training arc' },
        { label: 'Transmigration', value: 'transmigration' },
        { label: 'Trauma', value: 'trauma' },
        { label: 'TS', value: 'ts' },
        { label: 'Undead', value: 'undead' },
        { label: 'Undead Protagonist', value: 'undead protagonist' },
        { label: 'Underworld', value: 'underworld' },
        { label: 'Underworld Setting', value: 'underworld setting' },
        { label: 'Urban Fantasy', value: 'urban fantasy' },
        { label: 'Vampire', value: 'vampire' },
        { label: 'Villain Protagonist', value: 'villain protagonist' },
        { label: 'Violence', value: 'violence' },
        { label: 'Virtual Reality', value: 'virtual reality' },
        { label: 'Virtual World', value: 'virtual world' },
        { label: 'War Arc', value: 'war arc' },
        { label: 'War Strategy', value: 'war strategy' },
        { label: 'Warrior Protagonist', value: 'warrior protagonist' },
        { label: 'Weak To Strong', value: 'weak to strong' },
        { label: 'Werewolf', value: 'werewolf' },
        { label: 'Wholesome', value: 'wholesome' },
        { label: 'Wolf Girl', value: 'wolf girl' },
        { label: 'Wuxia', value: 'wuxia' },
        { label: 'Xianxia', value: 'xianxia' },
        { label: 'Yaoi', value: 'yaoi' },
        { label: 'Yuri', value: 'yuri' },
      ],
      type: FilterTypes.ExcludableCheckboxGroup,
    },
    author: {
      label: 'Author',
      value: '',
      type: FilterTypes.TextInput,
    },
    uploader: {
      label: 'Uploader',
      value: '',
      type: FilterTypes.TextInput,
    },
    translator_group: {
      label: 'Translator Group',
      value: '',
      type: FilterTypes.TextInput,
    },
    country: {
      label: 'Country',
      value: '',
      type: FilterTypes.TextInput,
    },
    year_from: {
      label: 'Year From',
      value: '',
      type: FilterTypes.TextInput,
    },
    year_to: {
      label: 'Year To',
      value: '',
      type: FilterTypes.TextInput,
    },
  } satisfies Filters;
}

export default new FuckNovelpia();
