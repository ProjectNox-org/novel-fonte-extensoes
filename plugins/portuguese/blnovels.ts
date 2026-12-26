import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { Plugin } from '@/types/plugin';
import { CheerioAPI, load as parseHTML } from 'cheerio';
import { NovelStatus } from '@libs/novelStatus';
import dayjs from 'dayjs';

const SITE = 'https://blnovels.com';

const CHAPTER_WEBVIEW_HINT =
  'Cloudflare check required: open the chapter in WebView, complete the check, then retry.';
const SITE_WEBVIEW_HINT =
  'Cloudflare check required: open the source in WebView, complete the check, then retry.';

// Keep block detection and error codes inline instead of importing
// @libs/pluginError, because QuickJS in the app only provides a fixed set of
// @libs modules.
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

// Lowercase titles used by Cloudflare/bot interstitials; seeing one of these
// in a refusal (or non-2xx/200 interstitial) means we got a challenge page.
const CHALLENGE_TITLES = [
  'bot verification',
  'checking your browser...',
  'just a moment...',
  'attention required! | cloudflare',
  'one moment please...',
  'one moment...',
  'un instant...',
  'you are being redirected...',
  'redirecting...',
];

const CHAPTER_CONTENT_SELECTORS = [
  '.reading-content .bl-chapter-prose',
  '.reading-content .text-left',
  '.bl-nm-prose.reading-content',
  '.reading-content',
  '.text-left',
];

const CHAPTER_NOISE_SELECTOR =
  'script, style, noscript, iframe, ins, .code-block, .adsbygoogle, .bl-wattpad-bubble, .bl-nm-protection-toast, .bl-nm-alert-banner';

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

type FetchHtmlOptions = {
  method?: string;
  referrer?: string;
  headers?: Record<string, string>;
  // Treat HTTP 404 as an empty result instead of throwing: used when paging
  // past the last listing/search page (WordPress answers those with 404).
  allowNotFound?: boolean;
  isChapter?: boolean;
};

class BlNovels implements Plugin.PluginBase {
  id = 'blnovels';
  name = 'BL Novels';
  version = '1.0.2';
  icon = 'src/pt-br/blnovels/icon.png';
  site = SITE;

  // Do not override User-Agent: fetchApi sends the app's native WebView agent
  // so cf_clearance cookies earned when the reader solves Cloudflare in
  // WebView stay valid on subsequent requests (see fucknovelpia #2730/#2988).
  private headers = {
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
    Referer: `${SITE}/`,
  };

  private throwIfBlocked(
    response: Response,
    body: string,
    url: string,
    isChapter: boolean,
  ): void {
    const hint = isChapter ? CHAPTER_WEBVIEW_HINT : SITE_WEBVIEW_HINT;
    const mitigated = (
      response.headers?.get?.('cf-mitigated') || ''
    ).toLowerCase();
    const isRefusal = [403, 429, 503].includes(response.status);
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
        `Could not reach site (HTTP ${response.status}) at ${url}`,
      );
    }
    if (isChallengeBody(body, url, response.url)) {
      throw pluginError(ERROR_MESSAGES.Captcha, hint, 403);
    }
  }

  private async fetchHtml(
    url: string,
    options: FetchHtmlOptions = {},
  ): Promise<string> {
    const headers = options.headers
      ? { ...this.headers, ...options.headers }
      : this.headers;
    const res = await fetchApi(url, {
      headers,
      method: options.method,
      referrer: options.referrer,
    });
    const body = await res.text();
    const mitigated = (res.headers?.get?.('cf-mitigated') || '').toLowerCase();
    if (
      options.allowNotFound &&
      res.status === 404 &&
      (!mitigated || mitigated === 'none')
    ) {
      return '';
    }
    this.throwIfBlocked(res, body, url, Boolean(options.isChapter));
    return body;
  }

  // WordPress stores covers as `name-WxH.ext` thumbnails; strip the size
  // suffix to use the full-size original (verified live HTTP 200 across
  // 2022–2026 uploads).
  private coverUrl(src?: string): string | undefined {
    if (!src) return undefined;
    if (!/^https?:\/\//.test(src)) return src;
    if (src === SITE) return undefined;
    return src.replace(/-\d+x\d+(\.[a-z0-9]+)$/i, '$1');
  }

  private toPath(url: string): string {
    return url.startsWith(SITE) ? url.slice(SITE.length) : url;
  }

  parseNovels($: CheerioAPI): Plugin.NovelItem[] {
    const novels: Plugin.NovelItem[] = [];
    const seen = new Set<string>();

    $('.manga-title-badges').remove();

    const redesignCards = $('article.bl-nm-card, .bl-nm-card');
    if (redesignCards.length > 0) {
      redesignCards.each((_, element) => {
        const card = $(element);
        const link = card.find('.bl-nm-card__title a').first();
        const name =
          link.text().replace(/\s+/g, ' ').trim() ||
          card.find('.bl-nm-card__title').text().replace(/\s+/g, ' ').trim();
        const href = (link.attr('href') || '').trim();
        if (!name || !href) return;

        const path = this.toPath(href);
        if (seen.has(path)) return;
        seen.add(path);

        const img = card.find('.bl-nm-card__cover img, img').first();
        const cover = this.coverUrl(
          img.attr('data-src') ||
            img.attr('data-srcset')?.split(' ')[0] ||
            img.attr('src'),
        );

        novels.push({ name, cover, path });
      });
      return novels;
    }

    $('.page-item-detail, .c-tabs-item__content').each((_, element) => {
      const link = $(element).find('.post-title a').first();
      const name =
        link.text().trim() || $(element).find('.post-title').text().trim();
      const href = (link.attr('href') || '').trim();
      if (!name || !href) return;

      const path = this.toPath(href);
      if (seen.has(path)) return;
      seen.add(path);

      const img = $(element).find('img').first();
      const cover = this.coverUrl(
        img.attr('data-src') ||
          img.attr('data-srcset')?.split(' ')[0] ||
          img.attr('src'),
      );

      novels.push({ name, cover, path });
    });

    return novels;
  }

  private buildListingUrl(
    pageNo: number,
    { filters, showLatestNovels }: Plugin.PopularNovelsOptions<Filters>,
  ): string {
    const genre = String(filters?.genre?.value || '').trim();
    const collection = String(filters?.collection?.value || '').trim();

    let path: string;
    if (genre) {
      path = `/genero/${encodeURIComponent(genre)}/`;
    } else if (collection === 'completas' || collection === 'nacionais') {
      path = `/${collection}/`;
    } else {
      path = '/novel/';
    }

    if (pageNo > 1) {
      path += `page/${pageNo}/`;
    }

    const orderBy = showLatestNovels
      ? 'latest'
      : String(filters?.m_orderby?.value || '').trim();
    const query = orderBy ? `?m_orderby=${encodeURIComponent(orderBy)}` : '';

    return SITE + path + query;
  }

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    const url = this.buildListingUrl(pageNo, options);
    // Page 1 failing (any status) must throw; only a genuine past-the-end
    // 404 on later pages is allowed to come back empty.
    const html = await this.fetchHtml(url, {
      allowNotFound: pageNo > 1,
    });
    if (!html) return [];
    return this.parseNovels(parseHTML(html));
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const term = (searchTerm || '').trim();
    if (!term) return [];
    const pagePath = pageNo > 1 ? `/page/${pageNo}` : '';
    const url = `${SITE}${pagePath}/?s=${encodeURIComponent(term)}&post_type=wp-manga`;
    const html = await this.fetchHtml(url, { allowNotFound: true });
    if (!html) return [];
    return this.parseNovels(parseHTML(html));
  }

  private parseStatus(text: string): string | undefined {
    if (!text) return undefined;
    if (/on\s*-?\s*going|andamento/i.test(text)) return NovelStatus.Ongoing;
    if (/complet|conclu[íi]d|finaliz/i.test(text)) return NovelStatus.Completed;
    if (/cancel|abandon|drop/i.test(text)) return NovelStatus.Cancelled;
    if (/hold|hiatus|hiato|pausad/i.test(text)) return NovelStatus.OnHiatus;
    if (/upcoming|em breve/i.test(text)) return NovelStatus.Unknown;
    return undefined;
  }

  // Chapter dates render as e.g. `24 minutos ago` or `title="15 horas ago"`
  // (mixed Portuguese unit + English "ago"); older chapters ship an empty
  // placeholder, for which we return null rather than inventing a date.
  private parseReleaseDate(raw?: string): string | null {
    if (!raw) return null;
    const match = raw.match(/(\d+)\s*([a-záéêíóúãõç]+)/i);
    if (!match) return null;
    const amount = parseInt(match[1], 10);
    const unit = match[2].toLowerCase();

    let calendarUnit: string;
    if (unit.startsWith('seg') || unit.startsWith('second')) {
      calendarUnit = 'second';
    } else if (unit.startsWith('min')) {
      calendarUnit = 'minute';
    } else if (unit.startsWith('hor') || unit.startsWith('hour')) {
      calendarUnit = 'hour';
    } else if (unit.startsWith('dia') || unit.startsWith('day')) {
      calendarUnit = 'day';
    } else if (unit.startsWith('sem') || unit.startsWith('week')) {
      calendarUnit = 'week';
    } else if (
      unit.startsWith('month') ||
      unit.startsWith('me') ||
      unit.startsWith('m')
    ) {
      calendarUnit = 'month';
    } else if (unit.startsWith('an') || unit.startsWith('year')) {
      calendarUnit = 'year';
    } else {
      return null;
    }
    return dayjs()
      .subtract(amount, calendarUnit as dayjs.ManipulateType)
      .format('YYYY-MM-DD');
  }

  private parseChapters($: CheerioAPI): Plugin.ChapterItem[] {
    const chapters: Plugin.ChapterItem[] = [];
    const items = $('li.wp-manga-chapter');
    const total = items.length;

    items.each((index, element) => {
      const link = $(element).find('a').first();
      const href = (link.attr('href') || '').trim();
      if (!href || href === '#' || /^javascript:/i.test(href)) return;

      let name = link
        .find('.bl-nm-chap-name')
        .first()
        .text()
        .replace(/\s+/g, ' ')
        .trim();
      if (!name) {
        const clone = link.clone();
        clone.find('.bl-nm-chap-date, .bl-nm-card__chap-new').remove();
        name = clone.text().replace(/\s+/g, ' ').trim();
      }
      if (!name) return;

      let releaseRaw =
        $(element).find('.bl-nm-chap-date__text').first().text().trim() ||
        $(element).find('span.chapter-release-date a').attr('title') ||
        $(element).find('span.chapter-release-date').text().trim();
      if (!releaseRaw) {
        const dateEl = $(element).find('.bl-nm-chap-date').first().clone();
        dateEl.find('.bl-nm-card__chap-new').remove();
        releaseRaw = dateEl.text().replace(/\s+/g, ' ').trim();
      }

      chapters.push({
        name,
        path: this.toPath(href),
        releaseTime: this.parseReleaseDate(releaseRaw),
        // The site lists chapters newest first; number them from the oldest
        // chapter and reverse below so the app reads oldest first.
        chapterNumber: total - index,
      });
    });

    return chapters.reverse();
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const novelUrl = SITE + novelPath;
    const html = await this.fetchHtml(novelUrl);
    const $ = parseHTML(html);

    $('.manga-title-badges').remove();
    const coverImg = $('.summary_image img, .bl-nm-cover img').first();
    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name: $('h1.bl-nm-novel-title, .post-title h1')
        .first()
        .text()
        .replace(/\s+/g, ' ')
        .trim(),
      cover: this.coverUrl(coverImg.attr('data-src') || coverImg.attr('src')),
    };

    $('.bl-nm-meta-strip .bl-nm-meta-item').each((_, element) => {
      const label = $(element).find('dt').first().text().trim();
      const dd = $(element).find('dd').first();
      if (/^autor/i.test(label)) {
        const authors = dd
          .find('a')
          .map((i, el) => $(el).text().trim())
          .get()
          .filter(Boolean);
        novel.author =
          authors.length > 0
            ? authors.join(', ')
            : dd.text().replace(/\s+/g, ' ').trim() || undefined;
      } else if (/^artist/i.test(label)) {
        const artists = dd
          .find('a')
          .map((i, el) => $(el).text().trim())
          .get()
          .filter(Boolean);
        novel.artist =
          artists.length > 0
            ? artists.join(', ')
            : dd.text().replace(/\s+/g, ' ').trim() || undefined;
      } else if (/^status/i.test(label)) {
        novel.status = this.parseStatus(dd.text().replace(/\s+/g, ' ').trim());
      }
    });

    $('.post-content_item').each((_, element) => {
      const heading = $(element).find('h5').first().text().trim();
      if (/^autor/i.test(heading) && !novel.author) {
        const authors = $(element)
          .find('.author-content a')
          .map((i, el) => $(el).text().trim())
          .get()
          .filter(Boolean);
        novel.author = authors.length
          ? authors.join(', ')
          : $(element).find('.summary-content').first().text().trim() ||
            undefined;
      } else if (/^status/i.test(heading) && !novel.status) {
        novel.status = this.parseStatus(
          $(element).find('.summary-content').first().text(),
        );
      } else if (/^artist/i.test(heading) && !novel.artist) {
        novel.artist =
          $(element).find('.summary-content').first().text().trim() ||
          undefined;
      }
    });

    if (!novel.status) {
      novel.status = this.parseStatus($('.bl-nm-status-pill').first().text());
    }

    const genreSet = new Set<string>();
    $('.bl-nm-genres-links a, .genres-content a').each((_, el) => {
      const genre = $(el).text().replace(/\s+/g, ' ').trim();
      if (genre) genreSet.add(genre);
    });
    if (genreSet.size > 0) {
      novel.genres = Array.from(genreSet).join(',');
    }

    const rating = parseFloat(
      $('.post-rating .post-total-rating span.score').first().text().trim(),
    );
    if (!Number.isNaN(rating) && rating > 0) novel.rating = rating;

    const summaryContainer = $(
      'div.description-summary div.summary__content, .bl-nm-synopsis-box',
    ).first();
    const paragraphs = summaryContainer
      .find('p')
      .map((i, el) => $(el).text().trim())
      .get()
      .filter(Boolean);
    novel.summary = paragraphs.length
      ? paragraphs.join('\n\n')
      : summaryContainer.text().trim() || undefined;

    // Chapter list is rendered inline server-side. If that ever stops being
    // true, fall back to Madara's ajax chapter-list endpoint without masking
    // challenge/403 errors.
    let chapters = this.parseChapters($);
    if (chapters.length === 0) {
      const ajaxUrl = `${novelUrl.replace(/\/?$/, '/')}ajax/chapters/`;
      const ajaxHtml = await this.fetchHtml(ajaxUrl, {
        method: 'POST',
        referrer: novelUrl,
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      if (ajaxHtml) chapters = this.parseChapters(parseHTML(ajaxHtml));
    }
    novel.chapters = chapters;

    return novel;
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const html = await this.fetchHtml(SITE + chapterPath, { isChapter: true });
    const $ = parseHTML(html);

    let chapterHtml = '';
    for (const selector of CHAPTER_CONTENT_SELECTORS) {
      const candidate = $(selector).first();
      if (!candidate.length) continue;
      const clone = candidate.clone();
      clone.find(CHAPTER_NOISE_SELECTOR).remove();
      const plainText = clone.text().replace(/\s+/g, ' ').trim();
      if (plainText.length >= 50 || clone.find('img').length > 0) {
        chapterHtml = clone.html()?.trim() || '';
        break;
      }
    }

    if (!chapterHtml) {
      throw pluginError(
        ERROR_MESSAGES.EmptyContent,
        `Chapter content not found or too short at ${chapterPath}`,
      );
    }
    return chapterHtml;
  }

  resolveUrl = (path: string): string => SITE + path;

  filters = {
    collection: {
      type: FilterTypes.Picker,
      label: 'Coleção',
      value: '',
      options: [
        { label: 'Todas', value: '' },
        { label: 'Concluídas', value: 'completas' },
        { label: 'Nacionais', value: 'nacionais' },
      ],
    },
    genre: {
      type: FilterTypes.Picker,
      label: 'Gênero',
      value: '',
      options: [
        { label: 'Todos', value: '' },
        { label: '+16', value: '16' },
        { label: '+19', value: '19' },
        { label: 'Abuso', value: 'abuso' },
        { label: 'Ação', value: 'acao' },
        { label: 'Adulto', value: 'adulto' },
        { label: 'Age Gap', value: 'age-gap' },
        { label: 'Alfa x Alfa', value: 'alfa-x-alfa' },
        { label: 'Alfa x Beta', value: 'alfa-x-beta' },
        { label: 'Alfa x Omega', value: 'alfa-x-omega' },
        { label: 'Aminésia', value: 'aminesia' },
        { label: 'Anti-herói', value: 'anti-heroi' },
        { label: 'Apocalipse', value: 'apocalipse' },
        { label: 'Assassinato', value: 'assassinato' },
        { label: 'Aventura', value: 'aventura' },
        { label: 'BDSM', value: 'bdsm' },
        { label: 'BG', value: 'bg' },
        { label: 'BL', value: 'bl' },
        { label: 'Black Flag', value: 'black-flag' },
        { label: 'Boyslove', value: 'boyslove' },
        { label: 'casamento arranjado', value: 'casamento-arranjado' },
        { label: 'Celebridade', value: 'celebridade' },
        { label: 'Comédia', value: 'comedia' },
        { label: 'Cotidiano', value: 'cotidiano' },
        { label: 'Crime', value: 'crime' },
        { label: 'Cultivo', value: 'cultivo' },
        { label: 'Danmei', value: 'danmei' },
        { label: 'Delulu', value: 'delulu' },
        { label: 'Detetive', value: 'detetive' },
        { label: 'Disfarce', value: 'disfarce' },
        { label: 'Drama', value: 'drama' },
        { label: 'Drogas', value: 'drogas' },
        { label: 'Enemie To Lovers', value: 'enemie-to-lovers' },
        { label: 'Escolar', value: 'escolar' },
        { label: 'Escritório', value: 'escritorio' },
        { label: 'Español', value: 'espanol' },
        { label: 'Esportes', value: 'esportes' },
        { label: 'Ex-Hétero', value: 'ex-hetero' },
        { label: 'Fantasia', value: 'fantasia' },
        { label: 'Ficção Científica', value: 'ficcao-cientifica' },
        { label: 'Friends to Lovers', value: 'friends-to-lovers' },
        { label: 'Fuga', value: 'fuga' },
        { label: 'Girls Love', value: 'girls-love' },
        { label: 'GL', value: 'gl' },
        { label: 'Guarda Costas', value: 'guarda-costas' },
        { label: 'guerra', value: 'guerra' },
        { label: 'Guideverse', value: 'guideverse' },
        { label: 'Guideverso', value: 'guideverso' },
        { label: 'Hardcore', value: 'hardcore' },
        { label: 'Híbrido', value: 'hibrido' },
        { label: 'Histórico', value: 'historico' },
        { label: 'Horror', value: 'horror' },
        { label: 'Hunterverse', value: 'hunterverse' },
        { label: 'Incesto', value: 'incesto' },
        { label: 'Interestelar', value: 'interestelar' },
        { label: 'Intriga Política', value: 'intriga-politica' },
        { label: 'Investigação', value: 'investigacao' },
        { label: 'Máfia', value: 'mafia' },
        { label: 'Mal Entendido', value: 'mal-entendido' },
        { label: 'Mature', value: 'mature' },
        { label: 'Mistério', value: 'misterio' },
        { label: 'Moderno', value: 'moderno' },
        { label: 'Monstros', value: 'monstros' },
        { label: 'Mpreg', value: 'mpreg' },
        { label: 'novel chinesa', value: 'novel-chinesa' },
        { label: 'Obsessivo', value: 'obsessivo' },
        { label: 'Omegaverse', value: 'omegaverse' },
        { label: 'Parceiros de Foda', value: 'parceiros-de-foda' },
        { label: 'Passado Traumático', value: 'passado-traumatico' },
        { label: 'Policial', value: 'policial' },
        { label: 'Português', value: 'portugues' },
        { label: 'Primeiro Amor', value: 'primeiro-amor' },
        { label: 'Prostituição', value: 'prostituicao' },
        { label: 'Psicológico', value: 'psicologico' },
        { label: 'Realeza', value: 'realeza' },
        { label: 'Renascimento', value: 'renascimento' },
        { label: 'Romance', value: 'romance' },
        { label: 'Romance (BL)', value: 'romance-bl-2' },
        { label: 'romance histórico', value: 'romance-historico' },
        { label: 'School Life', value: 'school-life' },
        { label: 'Segunda Chance', value: 'segunda-chance' },
        { label: 'Shounen', value: 'shounen' },
        { label: 'Shounen-ai', value: 'shounen-ai' },
        { label: 'Slice of Life', value: 'slice-of-life' },
        { label: 'Slow Burn', value: 'slow-burn' },
        { label: 'Smut', value: 'smut' },
        { label: 'Sobrenatural', value: 'sobrenatural' },
        { label: 'Sobrevivência', value: 'sobrevivencia' },
        { label: 'Submissão', value: 'submissao' },
        { label: 'Supernatural', value: 'supernatural' },
        { label: 'Suspense', value: 'suspense' },
        { label: 'Terror', value: 'terror' },
        { label: 'Thriller', value: 'thriller' },
        { label: 'Tragédia', value: 'tragedia' },
        { label: 'Tragedy', value: 'tragedy' },
        { label: 'Transmigração', value: 'transmigracao' },
        { label: 'Trauma', value: 'trauma' },
        { label: 'Universidade', value: 'universidade' },
        { label: 'Unlimited Flow', value: 'unlimited-flow' },
        { label: 'Vampiro', value: 'vampiro' },
        { label: 'Vingança', value: 'vinganca' },
        { label: 'Wuxia', value: 'wuxia' },
        { label: 'Xianxia', value: 'xianxia' },
        { label: 'Xuanhuan', value: 'xuanhuan' },
        { label: 'Yakuza', value: 'yakuza' },
        { label: 'Yandere', value: 'yandere' },
        { label: 'Yaoi', value: 'yaoi' },
        { label: 'Yuri', value: 'yuri' },
        { label: 'Zumbi', value: 'zumbi' },
      ],
    },
    m_orderby: {
      type: FilterTypes.Picker,
      label: 'Ordem',
      value: 'latest',
      options: [
        { label: 'Mais recentes', value: 'latest' },
        { label: 'Em alta', value: 'trending' },
        { label: 'Mais lidas', value: 'views' },
        { label: 'Melhor avaliadas', value: 'rating' },
        { label: 'Novidades', value: 'new-manga' },
        { label: 'A–Z', value: 'alphabet' },
      ],
    },
  } satisfies Filters;
}

export default new BlNovels();
