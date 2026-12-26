import { load as parseHTML } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { Filters } from '@libs/filterInputs';

type BloggerEntry = {
  title?: { $t: string };
  link?: { rel: string; href: string }[];
  media$thumbnail?: { url?: string };
  published?: { $t: string };
  updated?: { $t: string };
  content?: { $t: string };
  category?: { term?: string }[];
};

class BlogDoAnonNovelsPlugin implements Plugin.PluginBase {
  id = 'blogdoamonnovels';
  name = 'Blog do Amon Novels';
  version = '1.0.3';
  icon = 'src/pt-br/blogdoamonnovels/icon.png';
  site = 'https://www.blogdoamonnovels.com';

  private normalizePath(urlOrPath: string): string {
    return urlOrPath
      .replace(this.site, '')
      .split(/[?#]/)[0]
      .replace(/\/+$/, '');
  }

  private extractChapterCategory(
    loadedCheerio: ReturnType<typeof parseHTML>,
  ): string | undefined {
    const legacyCat = loadedCheerio('#clwd').text().split("'")[1]?.trim();
    if (legacyCat) return legacyCat;

    const dataLabel = loadedCheerio('#nextPrevJSbottom')
      .attr('data-label')
      ?.trim();
    if (dataLabel) return dataLabel;

    let scriptCat: string | undefined;
    loadedCheerio('script').each((_, el) => {
      if (scriptCat) return;
      const scriptText = loadedCheerio(el).html() || '';
      if (
        !scriptText.includes('lista-capitulos') &&
        !scriptText.includes('carregarCapitulos') &&
        !scriptText.includes('feeds/posts/')
      ) {
        return;
      }
      const match = scriptText.match(
        /(?:const|let|var)\s+categoria\s*=\s*(['"])([^'"]+)\1/,
      );
      const value = match?.[2]?.trim();
      if (value) {
        scriptCat = value;
      }
    });

    return scriptCat;
  }

  parseNovels(json: string) {
    const novels: Plugin.NovelItem[] = [];

    const result = JSON.parse(json);

    if (!result?.feed || !Array.isArray(result.feed.entry)) {
      return novels;
    }

    result.feed.entry.forEach((n: BloggerEntry) => {
      const novelName: string = n.title?.$t?.trim() || '';

      const novelUrl = n.link?.find(
        (t: { rel: string }) => 'alternate' == t.rel,
      )?.href;
      if (!novelUrl || !novelName) return;

      const coverUrl = n.media$thumbnail?.url?.replace('/s72-c/', '/w340/');

      const novel = {
        name: novelName,
        cover: coverUrl,
        path: novelUrl.replace(this.site, ''),
      };

      novels.push(novel);
    });

    return novels;
  }

  async popularNovels(
    pageNo: number,
    { showLatestNovels }: Plugin.PopularNovelsOptions<typeof this.filters>,
  ): Promise<Plugin.NovelItem[]> {
    if (showLatestNovels) {
      return this.searchNovels('', pageNo);
    }

    if (pageNo > 1) {
      return [];
    }
    const body = await fetchApi(this.site).then(result => result.text());

    const loadedCheerio = parseHTML(body);

    const novels: Plugin.NovelItem[] = [];

    loadedCheerio('.PopularPosts article').each((idx, ele) => {
      if (!loadedCheerio(ele).find('.item-thumbnail').length) return;
      const novelName = loadedCheerio(ele).find('h3 a').text().trim();
      const novelUrl = loadedCheerio(ele).find('h3 a').attr('href');
      const coverUrl = loadedCheerio(ele).find('img').attr('src');
      if (!novelUrl || !novelName) return;

      const novel = {
        name: novelName,
        cover: coverUrl,
        path: novelUrl.replace(this.site, ''),
      };

      novels.push(novel);
    });

    return novels;
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const body = await fetchApi(this.site + novelPath).then(r => r.text());

    const loadedCheerio = parseHTML(body);

    const novel: Plugin.SourceNovel = {
      path: novelPath,
      name:
        loadedCheerio('h1[itemprop="name"]').first().text().trim() ||
        loadedCheerio('[itemprop="name"]').first().text().trim() ||
        'Untitled',
      cover: loadedCheerio('img[itemprop="image"]').attr('src'),
      summary: loadedCheerio('#synopsis')
        .find('br')
        .replaceWith('\n')
        .end()
        .text()
        .trim(),
      chapters: [],
    };

    novel.author = loadedCheerio('#extra-info dl:contains("Autor") dd')
      .first()
      .text()
      .trim();

    novel.artist = loadedCheerio('#extra-info dl:contains("Artista") dd')
      .first()
      .text()
      .trim();

    novel.status = loadedCheerio('[data-status]').first().text().trim();

    novel.genres = loadedCheerio('dt:contains("Gênero:")')
      .parent()
      .find('a')
      .map((_, ex) => loadedCheerio(ex).text().trim())
      .toArray()
      .join(',');

    const cat = this.extractChapterCategory(loadedCheerio);

    if (!cat) {
      const chapters: Plugin.ChapterItem[] = [];

      loadedCheerio('#chapters chapter').each((idx, ele) => {
        const chapterName = loadedCheerio(ele).find('a').text().trim();
        const chapterUrl = loadedCheerio(ele).find('a').attr('href');
        if (!chapterUrl) return;

        chapters.push({
          name: chapterName,
          path: chapterUrl.replace(this.site, ''),
        });
      });

      novel.chapters = chapters.reverse().map((c, i) => ({
        ...c,
        name: c.name ? `${c.name} - Ch. ${i + 1}` : `Capítulo ${i + 1}`,
        chapterNumber: i + 1,
      }));

      if (!novel.summary) {
        const $summary = loadedCheerio('#chapters');
        $summary.find('h3').remove();
        $summary.find('div.flex').remove();
        $summary.find('div.separator').remove();
        $summary.find('#custom-hero').remove();
        $summary.find('[id=listItem]').remove();
        novel.summary = $summary.text().trim();
      }

      return novel;
    }

    const maxResults = 150;
    const maxPages = 50;
    let startIndex = 1;
    let totalResults = 0;
    let pageCount = 0;
    const normalizedNovelPath = this.normalizePath(novelPath);
    const seenPaths = new Set<string>();

    const chapters: Plugin.ChapterItem[] = [];
    while (pageCount < maxPages) {
      pageCount++;
      const jsonUrl = `${this.site}/feeds/posts/summary/-/${encodeURIComponent(cat)}?alt=json&orderby=published&start-index=${startIndex}&max-results=${maxResults}`;
      const bodyResponse = await fetchApi(jsonUrl).then(result =>
        result.text(),
      );

      const result = JSON.parse(bodyResponse);
      const entries: BloggerEntry[] | undefined = result?.feed?.entry;

      if (!Array.isArray(entries) || entries.length === 0) {
        break;
      }

      const parsedTotal = parseInt(
        result.feed?.openSearch$totalResults?.$t || '0',
        10,
      );
      if (parsedTotal > 0) {
        totalResults = parsedTotal;
      }

      entries.forEach((n: BloggerEntry) => {
        const titleText = (n.title?.$t || '').trim();
        const chapterUrl = n.link?.find(
          (t: { rel: string }) => 'alternate' == t.rel,
        )?.href;
        if (!chapterUrl) return;

        const chapterPath = chapterUrl.replace(this.site, '');
        const normalizedChapterPath = this.normalizePath(chapterPath);

        // Skip self / series index post
        if (
          normalizedChapterPath === normalizedNovelPath ||
          n.category?.some(c => c.term === 'Series') ||
          (titleText && titleText === novel.name)
        ) {
          return;
        }

        if (seenPaths.has(normalizedChapterPath)) {
          return;
        }
        seenPaths.add(normalizedChapterPath);

        let chapterName = titleText;
        if (!chapterName && n.content?.$t) {
          try {
            const dom = parseHTML(n.content.$t);
            chapterName = dom('.conteudo_teste center h1')
              .first()
              .text()
              .trim();
          } catch {
            /* empty */
          }
        }

        const dateStr = n.published?.$t || n.updated?.$t;
        const parsedDate = dateStr ? new Date(dateStr) : null;
        const releaseTime =
          parsedDate && !Number.isNaN(parsedDate.getTime())
            ? parsedDate.toISOString()
            : undefined;

        chapters.push({
          name: chapterName,
          path: chapterPath,
          releaseTime,
        });
      });

      startIndex += entries.length;
      if (totalResults > 0 && startIndex > totalResults) {
        break;
      }
    }

    novel.chapters = chapters.reverse().map((c, i) => ({
      ...c,
      name: c.name ? `${c.name} - Ch. ${i + 1}` : `Capítulo ${i + 1}`,
      chapterNumber: i + 1,
    }));
    return novel;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const params = new URLSearchParams();
    const maxResults = 10;

    params.append('alt', 'json');
    if (pageNo > 1) {
      params.append('start-index', `${(pageNo - 1) * maxResults + 1}`);
    }
    params.append('max-results', `${maxResults}`);
    params.append('q', `label:Series ${searchTerm}`.trim());

    const jsonUrl = `${this.site}/feeds/posts/summary?` + params.toString();
    const json = await fetchApi(jsonUrl).then(result => result.text());

    return this.parseNovels(json);
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const body = await fetchApi(this.site + chapterPath).then(r => r.text());
    const loadedCheerio = parseHTML(body);

    const $readerarea = loadedCheerio('.conteudo_teste');

    // Remove embedded scripts, styles, and ad placeholders
    $readerarea.find('script, style, ins').remove();

    // Remove empty paragraphs
    $readerarea.find('p').each((i, el) => {
      const $this = loadedCheerio(el);
      const $imgs = $this.find('img');
      const cleanContent = $this
        .text()
        ?.replace(/\s|&nbsp;/g, '')
        ?.replace(this.site, '');

      // Without images and empty content
      if ($imgs?.length === 0 && cleanContent?.length === 0) {
        $this.remove();
      }
    });

    return $readerarea.html() || '';
  }

  filters = {} satisfies Filters;
}

export default new BlogDoAnonNovelsPlugin();
