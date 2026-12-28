import { fetchApi } from '@libs/fetch';
import { Filters, FilterTypes } from '@libs/filterInputs';
import { Plugin } from '@/types/plugin';
import { load as parseHTML } from 'cheerio';
import { NovelStatus } from '@libs/novelStatus';

const SITE = 'https://drivedepobre.com';
const CDN = 'https://cdn.drivedepobre.com';

const WEBVIEW_HINT =
  'Cloudflare/anti-bot check required: open the source in WebView, complete the check, then retry.';

const ERROR_MESSAGES = {
  Cloudflare: 'Cloudflare is blocking requests. Try again later.',
  InvalidResponse: 'Invalid response from source.',
  NetworkError: 'Could not reach site, please try to open in webview.',
  NotFound: 'Content not found (404).',
  Processing: 'File is still being processed. Try again in a few minutes.',
  RateLimited: 'Too many requests (429). Please try again later.',
} as const;

const CATEGORIES = [
  { label: 'Ficção fantástica', value: '/livros/lQvWySPCnDHR' },
  { label: 'Ficção', value: '/livros/SktecvjDpb4-' },
  { label: 'Ficção científica', value: '/livros/q-M1lcizP1Dl' },
  { label: 'Romance', value: '/livros/2pA_bWMyvtan' },
  { label: 'Suspense e terror', value: '/livros/5MM5STkey2Gi' },
  { label: 'Infantojuvenil', value: '/livros/X1vxLA2nlvt6' },
  { label: 'Aventura', value: '/livros/TPO3n9PYX3vk' },
  { label: 'Policial', value: '/livros/Gw4xcbpE-AjS' },
  { label: 'Contos e crônicas', value: '/livros/dstu4261FRPO' },
  { label: 'Poemas e poesias', value: '/livros/a759G3QqvpQG' },
  { label: 'Humor', value: '/livros/Vkixtgj0POQn' },
  { label: 'Quadrinhos', value: '/livros/-RKe0hmsEdTL' },
  { label: 'Biografia e memórias', value: '/livros/crQusfIcM9NZ' },
  { label: 'Administração e economia', value: '/livros/6lgOlRlHA3N-' },
  { label: 'Artes e música', value: '/livros/-wQ6nh1UJYOl' },
  { label: 'Autoajuda', value: '/livros/AO3XXTaYhojh' },
  { label: 'Ciências', value: '/livros/1tHbq0BNUZQA' },
  { label: 'Concurso público', value: '/livros/bUauU3AzvAFO' },
  { label: 'Concursos', value: '/livros/jkfK0SSHI7DY' },
  { label: 'Didáticos', value: '/livros/IXGuGyOZJo2f' },
  { label: 'Direito', value: '/livros/0wIaJ0jgXOay' },
  { label: 'Espiritualidade', value: '/livros/RWulSLSW0ZXy' },
  { label: 'Esportes e jogos', value: '/livros/DNkJ13h_-cfp' },
  { label: 'Filosofia', value: '/livros/LNVGrAeuaLlB' },
  { label: 'Gastronomia', value: '/livros/8ISHLr54igsA' },
  { label: 'História', value: '/livros/tXoEKEvwVKef' },
  { label: 'Humanas e sociais', value: '/livros/H-ftMcrTOfG9' },
  { label: 'Informática', value: '/livros/m4Qb67n0UggK' },
  { label: 'Nutrição e dietas', value: '/livros/Rv9h2hZQovzI' },
  { label: 'Psicologia', value: '/livros/n7eDQ2dQN0Vb' },
  { label: 'Saúde e medicina', value: '/livros/XffVyNydH7v9' },
  { label: 'Turismo e guia de viagem', value: '/livros/DWkOT48VHbZx' },
];

const LETTER_OPTIONS = [
  { label: 'Todos', value: '' },
  { label: '#', value: 'num' },
  ...'abcdefghijklmnopqrstuvwxyz'.split('').map(ch => ({
    label: ch.toUpperCase(),
    value: ch,
  })),
];

function pluginError(code: string, message?: string, status?: number): Error {
  const err = new Error(message || code) as Error & {
    code: string;
    status?: number;
  };
  err.code = code;
  if (status !== undefined) {
    err.status = status;
  }
  return err;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isChallengeResponse(res: Response, body: string): boolean {
  const antibot = (res.headers?.get?.('x-antibot') || '').toLowerCase();
  const mitigated = (res.headers?.get?.('cf-mitigated') || '').toLowerCase();
  if (antibot === 'challenge' || (mitigated && mitigated !== 'none')) {
    return true;
  }
  if (/id=["']ddp-desafio-form["']/i.test(body)) return true;
  if (/só um instante\s*[—–-]\s*drive de pobre/i.test(body)) return true;
  if (/class=["'][^"']*cf-turnstile/i.test(body)) return true;
  return false;
}

function extractBookId(pathOrUrl: string): string {
  const m = pathOrUrl.match(/\/livros\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : '';
}

function sanitizeFileStem(title: string): string {
  return (
    title
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || 'livro'
  );
}

function parseQueryParams(queryStr: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of queryStr.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const k = eq >= 0 ? pair.slice(0, eq) : pair;
    const v = eq >= 0 ? pair.slice(eq + 1) : '';
    try {
      out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function parseHeadMarkdown(md: string): {
  author?: string;
  genres?: string;
  summary?: string;
} {
  const out: { author?: string; genres?: string; summary?: string } = {};
  if (!md) return out;

  const authorMatch = md.match(/^\s*-\s*\*?\*?Autor:?\*?\*?\s*:?\s*(.+)$/im);
  if (authorMatch) out.author = authorMatch[1].replace(/\*\*/g, '').trim();

  const catMatch = md.match(/^\s*-\s*\*?\*?Categoria:?\*?\*?\s*:?\s*(.+)$/im);
  if (catMatch) out.genres = catMatch[1].replace(/\*\*/g, '').trim();

  const synMatch = md.match(/##\s*Sinopse\s*\r?\n+([\s\S]+)$/i);
  if (synMatch) {
    out.summary = synMatch[1].replace(/\r\n/g, '\n').trim();
  } else {
    const paras = md
      .split(/\r?\n\r?\n/)
      .map(p => p.trim())
      .filter(
        p =>
          p && !p.startsWith('#') && !p.startsWith('![') && !p.startsWith('- '),
      );
    if (paras.length) out.summary = paras.join('\n\n');
  }
  return out;
}

function isValidBookPath(path: string): boolean {
  return /^\/livros\/[A-Za-z0-9_-]+$/.test(path);
}

class DriveDePobre implements Plugin.PluginBase {
  id = 'drivedepobre';
  name = 'Drive de Pobre';
  version = '1.0.0';
  icon = 'src/pt-br/drivedepobre/icon.png';
  site = SITE;

  // Do NOT override User-Agent so WebView session/anti-bot cookies stay aligned.
  private headers = {
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
    Referer: `${SITE}/`,
  };

  filters = {
    categoria: {
      type: FilterTypes.Picker,
      label: 'Categoria',
      value: '/livros/lQvWySPCnDHR',
      options: CATEGORIES,
    },
    letra: {
      type: FilterTypes.Picker,
      label: 'Letra',
      value: '',
      options: LETTER_OPTIONS,
    },
  } satisfies Filters;

  private async fetchText(
    url: string,
    extraHeaders?: Record<string, string>,
  ): Promise<string> {
    const res = await fetchApi(url, {
      headers: extraHeaders
        ? { ...this.headers, ...extraHeaders }
        : this.headers,
      referrer: `${SITE}/`,
      useWebview: true as unknown as string,
    });
    const body = await res.text();
    if (isChallengeResponse(res, body)) {
      throw pluginError(ERROR_MESSAGES.Cloudflare, WEBVIEW_HINT, res.status);
    }
    if (res.status === 429) {
      throw pluginError(
        ERROR_MESSAGES.RateLimited,
        ERROR_MESSAGES.RateLimited,
        429,
      );
    }
    if (res.status === 404) {
      throw pluginError(ERROR_MESSAGES.NotFound, ERROR_MESSAGES.NotFound, 404);
    }
    if (!res.ok) {
      throw pluginError(
        ERROR_MESSAGES.NetworkError,
        `Could not reach site (HTTP ${res.status}) at ${url}`,
        res.status,
      );
    }
    return body;
  }

  private parseBookGrid(html: string): Plugin.NovelItem[] {
    const $ = parseHTML(html);
    const seen = new Set<string>();
    const novels: Plugin.NovelItem[] = [];

    $('a.book-grid__link[href^="/livros/"]').each((_, el) => {
      const href = ($(el).attr('href') || '').split('?')[0].trim();
      if (!isValidBookPath(href) || seen.has(href)) return;
      const id = extractBookId(href);
      const name = (
        $(el).attr('title') ||
        $(el).find('.book-grid__title').text() ||
        $(el).text()
      )
        .replace(/\s+/g, ' ')
        .trim();
      if (!name) return;
      const imgSrc = $(el).find('img').attr('src') || '';
      const cover = imgSrc.startsWith('http')
        ? imgSrc
        : `${CDN}/${id}/capa.webp`;
      seen.add(href);
      novels.push({ name, path: href, cover });
    });

    return novels;
  }

  async popularNovels(
    pageNo: number,
    options?: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    // Pages beyond 1 only exist if pagination is used; the site renders full
    // alphabet-filtered folder grids on page 1.
    if (pageNo > 1) return [];

    const categoryPath =
      options?.filters?.categoria?.value || '/livros/lQvWySPCnDHR';
    const letter = options?.filters?.letra?.value || '';
    const url = letter
      ? `${SITE}${categoryPath}?letra=${encodeURIComponent(letter)}`
      : `${SITE}${categoryPath}`;

    const html = await this.fetchText(url);
    return this.parseBookGrid(html);
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const query = (searchTerm || '').trim();
    if (!query || pageNo > 1) return [];

    const html = await this.fetchText(
      `${SITE}/search?q=${encodeURIComponent(query)}`,
    );
    if (
      /nenhum|nada encontrado|0 resultado/i.test(html) &&
      !html.includes('Abrir pasta ')
    ) {
      return [];
    }

    const $ = parseHTML(html);
    const seen = new Set<string>();
    const novels: Plugin.NovelItem[] = [];

    $('a[href^="/livros/"]').each((_, el) => {
      const aria = ($(el).attr('aria-label') || '').trim();
      const iconText = $(el)
        .find('.material-icons')
        .text()
        .trim()
        .toLowerCase();
      const isFolder = /^abrir pasta\b/i.test(aria) || iconText === 'folder';
      if (!isFolder) return;

      const href = ($(el).attr('href') || '').split('?')[0].trim();
      if (!isValidBookPath(href) || seen.has(href)) return;
      const id = extractBookId(href);
      if (!id) return;

      const clone = $(el).clone();
      clone.find('.material-icons').remove();
      const name = clone.text().replace(/\s+/g, ' ').trim();
      if (!name) return;

      seen.add(href);
      novels.push({
        name,
        path: href,
        cover: `${CDN}/${id}/capa.webp`,
      });
    });

    return novels;
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const bookId = extractBookId(novelPath);
    if (!bookId) {
      throw pluginError(
        ERROR_MESSAGES.InvalidResponse,
        `Invalid book path: ${novelPath}`,
      );
    }

    const cleanPath = `/livros/${bookId}`;
    const html = await this.fetchText(`${SITE}${cleanPath}`);
    const $ = parseHTML(html);

    const name =
      $('h1.book-title').first().text().replace(/\s+/g, ' ').trim() ||
      $('title')
        .first()
        .text()
        .replace(/\s*-\s*Drive de Pobre\s*$/i, '')
        .trim() ||
      'Sem título';

    const coverEl = $('img.book-cover-img').first().attr('src') || '';
    const cover = coverEl.startsWith('http')
      ? coverEl
      : `${CDN}/${bookId}/capa.webp`;

    let author: string | undefined;
    let genres: string | undefined;
    let summary: string | undefined;

    const headMatch = html.match(/headMarkdownHref\s*:\s*["']([^"']+)["']/);
    const headUrl = headMatch ? headMatch[1] : `${CDN}/${bookId}/HEAD.md`;
    try {
      const mdRes = await fetchApi(headUrl, {
        headers: {
          Accept: 'text/markdown,text/plain,*/*',
          Referer: `${SITE}${cleanPath}`,
        },
      });
      if (mdRes.ok) {
        const md = await mdRes.text();
        const parsed = parseHeadMarkdown(md);
        author = parsed.author;
        genres = parsed.genres;
        summary = parsed.summary;
      }
    } catch {
      // Optional metadata fetch must not break book loading.
    }

    const chapters: Plugin.ChapterItem[] = [];
    const seenFiles = new Set<string>();
    const safeStem = sanitizeFileStem(name);

    const addDoc = (fileId: string, type: 'epub' | 'pdf', label: string) => {
      if (!fileId || seenFiles.has(fileId)) return;
      seenFiles.add(fileId);
      const q = `type=${type}&book=${encodeURIComponent(bookId)}&name=${encodeURIComponent(safeStem)}`;
      chapters.push({
        name: label,
        path: `/livros/${fileId}?${q}`,
        chapterNumber: type === 'epub' ? 1 : 2,
      });
    };

    const readBtnId = $('#book-read-btn').attr('data-epub-id') || '';
    if (readBtnId) {
      addDoc(readBtnId, 'epub', `EPUB — ${name}`);
    }

    $('a.book-btn--download[href^="/livros/"]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const fileId = extractBookId(href);
      const event = (
        $(el).attr('data-umami-event') ||
        $(el).text() ||
        ''
      ).toUpperCase();
      if (event.includes('EPUB')) {
        addDoc(fileId, 'epub', `EPUB — ${name}`);
      } else if (event.includes('PDF')) {
        addDoc(fileId, 'pdf', `PDF — ${name}`);
      }
    });

    return {
      path: cleanPath,
      name,
      cover,
      author,
      genres,
      summary,
      status: NovelStatus.Completed,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const fileId = extractBookId(chapterPath);
    if (!fileId) {
      throw pluginError(
        ERROR_MESSAGES.InvalidResponse,
        `Invalid chapter path: ${chapterPath}`,
      );
    }

    const queryIdx = chapterPath.indexOf('?');
    const params =
      queryIdx >= 0 ? parseQueryParams(chapterPath.slice(queryIdx + 1)) : {};
    const docType: 'epub' | 'pdf' = params.type === 'pdf' ? 'pdf' : 'epub';
    const bookId = params.book || fileId;
    const stem = sanitizeFileStem(params.name || 'livro');
    const filename = `${stem}.${docType}`;

    const apiUrl = `${SITE}/api/file/${encodeURIComponent(fileId)}/download`;
    const res = await fetchApi(apiUrl, {
      headers: {
        Accept: 'application/json',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        Referer: `${SITE}/livros/${bookId}`,
      },
      referrer: `${SITE}/livros/${bookId}`,
      useWebview: true as unknown as string,
    });
    const rawBody = await res.text();

    if (isChallengeResponse(res, rawBody)) {
      throw pluginError(ERROR_MESSAGES.Cloudflare, WEBVIEW_HINT, res.status);
    }
    if (res.status === 202) {
      throw pluginError(
        ERROR_MESSAGES.Processing,
        ERROR_MESSAGES.Processing,
        202,
      );
    }
    if (res.status === 429) {
      throw pluginError(
        ERROR_MESSAGES.RateLimited,
        ERROR_MESSAGES.RateLimited,
        429,
      );
    }
    if (!res.ok) {
      throw pluginError(
        ERROR_MESSAGES.NetworkError,
        `Could not resolve download URL (HTTP ${res.status}).`,
        res.status,
      );
    }

    let parsed: {
      success?: boolean;
      data?: { downloadUrl?: string; viewUrl?: string };
    };
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw pluginError(
        ERROR_MESSAGES.InvalidResponse,
        ERROR_MESSAGES.InvalidResponse,
      );
    }

    const downloadUrl =
      parsed?.data?.downloadUrl || parsed?.data?.viewUrl || '';
    if (!downloadUrl || !/^https?:\/\//i.test(downloadUrl)) {
      throw pluginError(
        ERROR_MESSAGES.InvalidResponse,
        'Não foi possível obter a URL de download do arquivo.',
      );
    }

    const label = docType.toUpperCase();
    return `<div data-nox-document="${docType}" data-url="${escapeHtmlAttr(downloadUrl)}" data-filename="${escapeHtmlAttr(filename)}" data-referer="${SITE}/"><p>Este capítulo é um arquivo ${label}. Atualize o Project Nox para abrir diretamente no leitor de documentos.</p></div>`;
  }
}

export default new DriveDePobre();
