import { parse, SelectorType, isTraversal } from 'css-what';
import { _compileUnsafe as compileToken, prepareContext } from 'css-select';
import * as DomUtils from 'domutils';
import { isTag } from 'domhandler';
import * as boolbase from 'boolbase';
import { getDocumentRoot, groupSelectors } from './helpers.js';
import { isFilter, getLimit } from './positionals.js';

const defaultAdapter = { ...DomUtils, isTag };
const UNIVERSAL_SELECTOR = {
  type: SelectorType.Universal,
  namespace: null,
};

function withAdapter(options = {}) {
  if (options.adapter) {
    return options;
  }
  return { ...options, adapter: defaultAdapter };
}

export function is(element, selector, options = {}) {
  return some([element], selector, options);
}

export function some(elements, selector, options = {}) {
  if (typeof selector === 'function') return elements.some(selector);
  const opts = withAdapter(options);
  const [plain, filtered] = groupSelectors(parse(selector));
  return (
    (plain.length > 0 && elements.some(compileToken(plain, opts))) ||
    filtered.some(sel => filterBySelector(sel, elements, opts).length > 0)
  );
}

function filterByPosition(filterName, elems, data, options) {
  const num = typeof data === 'string' ? parseInt(data, 10) : NaN;
  switch (filterName) {
    case 'first':
    case 'lt':
      return elems;
    case 'last':
      return elems.length > 0 ? [elems[elems.length - 1]] : elems;
    case 'nth':
    case 'eq':
      return isFinite(num) && Math.abs(num) < elems.length
        ? [num < 0 ? elems[elems.length + num] : elems[num]]
        : [];
    case 'gt':
      return isFinite(num) ? elems.slice(num + 1) : [];
    case 'even':
      return elems.filter((_, i) => i % 2 === 0);
    case 'odd':
      return elems.filter((_, i) => i % 2 === 1);
    case 'not': {
      const filtered = new Set(filterParsed(data, elems, options));
      return elems.filter(e => !filtered.has(e));
    }
  }
}

export function filter(selector, elements, options = {}) {
  return filterParsed(parse(selector), elements, withAdapter(options));
}

function filterParsed(selector, elements, options) {
  if (elements.length === 0) return [];
  const opts = withAdapter(options);
  const [plainSelectors, filteredSelectors] = groupSelectors(selector);
  let found;
  if (plainSelectors.length) {
    const filtered = filterElements(elements, plainSelectors, opts);
    if (filteredSelectors.length === 0) {
      return filtered;
    }
    if (filtered.length) {
      found = new Set(filtered);
    }
  }
  for (
    let i = 0;
    i < filteredSelectors.length &&
    (found === null || found === undefined ? undefined : found.size) !==
      elements.length;
    i++
  ) {
    const filteredSelector = filteredSelectors[i];
    const missing = found
      ? elements.filter(e => opts.adapter.isTag(e) && !found.has(e))
      : elements;
    if (missing.length === 0) break;
    const filtered = filterBySelector(filteredSelector, elements, opts);
    if (filtered.length) {
      if (!found) {
        if (i === filteredSelectors.length - 1) {
          return filtered;
        }
        found = new Set(filtered);
      } else {
        filtered.forEach(el => found.add(el));
      }
    }
  }
  return typeof found !== 'undefined'
    ? found.size === elements.length
      ? elements
      : elements.filter(el => found.has(el))
    : [];
}

function filterBySelector(selector, elements, options) {
  const opts = withAdapter(options);
  if (selector.some(isTraversal)) {
    const root =
      opts.root !== undefined ? opts.root : getDocumentRoot(elements[0]);
    const query = findFilterElements(
      root,
      selector,
      opts,
      true,
      elements.length,
    );
    return elements.filter(el => query.includes(el));
  }
  return findFilterElements(elements, selector, opts, false, elements.length);
}

export function select(selector, root, options = {}, limit = Infinity) {
  if (typeof selector === 'function') {
    return find(root, selector, limit, withAdapter(options).adapter);
  }
  const opts = withAdapter(options);
  const [plain, filtered] = groupSelectors(parse(selector));
  const results = filtered.map(sel =>
    findFilterElements(root, sel, opts, true, limit),
  );
  if (plain.length) {
    results.push(findElements(root, plain, opts, limit));
  }
  if (results.length === 0) {
    return [];
  }
  if (results.length === 1) {
    return results[0].slice(0, limit);
  }
  return DomUtils.uniqueSort(results.flat()).slice(0, limit);
}

function findFilterElements(
  root,
  selector,
  options,
  queryForSelector,
  totalLimit,
) {
  const opts = withAdapter(options);
  const filterIndex = selector.findIndex(isFilter);
  const sub = selector.slice(0, filterIndex);
  const filterToken = selector[filterIndex];
  const partLimit = selector.length - 1 === filterIndex ? totalLimit : Infinity;
  const limit = getLimit(filterToken.name, filterToken.data, partLimit);
  if (limit === 0) return [];
  if (sub.length === 0 && !Array.isArray(root)) {
    if (
      queryForSelector &&
      selector.length > filterIndex + 1 &&
      isTraversal(selector[filterIndex + 1])
    ) {
      root = DomUtils.getChildren(root);
    }
  }
  const elemsNoLimit =
    sub.length === 0 && !Array.isArray(root)
      ? DomUtils.getChildren(root).filter(opts.adapter.isTag)
      : sub.length === 0
        ? (Array.isArray(root) ? root : [root]).filter(opts.adapter.isTag)
        : queryForSelector || sub.some(isTraversal)
          ? findElements(root, [sub], opts, limit)
          : filterElements(root, [sub], opts);
  const elems = elemsNoLimit.slice(0, limit);
  let result = filterByPosition(
    filterToken.name,
    elems,
    filterToken.data,
    opts,
  );
  if (result.length === 0 || selector.length === filterIndex + 1) {
    return result;
  }
  const remainingSelector = selector.slice(filterIndex + 1);
  const remainingHasTraversal = remainingSelector.some(isTraversal);
  let nextOpts = opts;
  if (remainingHasTraversal) {
    if (isTraversal(remainingSelector[0])) {
      const { type } = remainingSelector[0];
      if (type === SelectorType.Sibling || type === SelectorType.Adjacent) {
        result = prepareContext(result, opts.adapter, true);
      }
      remainingSelector.unshift(UNIVERSAL_SELECTOR);
    }
    nextOpts = {
      ...opts,
      relativeSelector: false,
      rootFunc: el => result.includes(el),
    };
  } else if (opts.rootFunc && opts.rootFunc !== boolbase.trueFunc) {
    nextOpts = { ...opts, rootFunc: boolbase.trueFunc };
  }
  return remainingSelector.some(isFilter)
    ? findFilterElements(result, remainingSelector, nextOpts, false, totalLimit)
    : remainingHasTraversal
      ? findElements(result, [remainingSelector], nextOpts, totalLimit)
      : filterElements(result, [remainingSelector], nextOpts);
}

function findElements(root, sel, options, limit) {
  const opts = withAdapter(options);
  const query = compileToken(sel, opts, root);
  return find(root, query, limit, opts.adapter);
}

function find(root, query, limit = Infinity, adapter = defaultAdapter) {
  const elems = prepareContext(root, adapter, query.shouldTestNextSiblings);
  return DomUtils.find(
    node => adapter.isTag(node) && query(node),
    elems,
    true,
    limit,
  );
}

function filterElements(elements, sel, options) {
  const opts = withAdapter(options);
  const els = (Array.isArray(elements) ? elements : [elements]).filter(
    opts.adapter.isTag,
  );
  if (els.length === 0) return els;
  const query = compileToken(sel, opts);
  return query === boolbase.trueFunc ? els : els.filter(query);
}
