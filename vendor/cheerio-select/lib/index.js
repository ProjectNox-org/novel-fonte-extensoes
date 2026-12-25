'use strict';
/* eslint-disable @typescript-eslint/no-require-imports */
Object.defineProperty(exports, '__esModule', { value: true });
exports.select = exports.filter = exports.some = exports.is = void 0;
const { parse, SelectorType, isTraversal } = require('css-what');
const { _compileUnsafe: compileToken, prepareContext } = require('css-select');
const DomUtils = require('domutils');
const { isTag } = require('domhandler');
const boolbase = require('boolbase');

const filterNames = new Set([
  'first',
  'last',
  'eq',
  'gt',
  'nth',
  'lt',
  'even',
  'odd',
]);
const defaultAdapter = { ...DomUtils, isTag };
const UNIVERSAL_SELECTOR = { type: SelectorType.Universal, namespace: null };

function isFilter(s) {
  if (s.type !== 'pseudo') return false;
  if (filterNames.has(s.name)) return true;
  if (s.name === 'not' && Array.isArray(s.data)) {
    return s.data.some(group => group.some(isFilter));
  }
  return false;
}

function getLimit(filterName, data, partLimit) {
  const num = data != null ? parseInt(data, 10) : NaN;
  switch (filterName) {
    case 'first':
      return 1;
    case 'nth':
    case 'eq':
      return isFinite(num) ? (num >= 0 ? num + 1 : Infinity) : 0;
    case 'lt':
      return isFinite(num)
        ? num >= 0
          ? Math.min(num, partLimit)
          : Infinity
        : 0;
    case 'gt':
      return isFinite(num) ? Infinity : 0;
    case 'odd':
      return 2 * partLimit;
    case 'even':
      return 2 * partLimit - 1;
    case 'last':
    case 'not':
      return Infinity;
  }
}

function getDocumentRoot(node) {
  while (node.parent) node = node.parent;
  return node;
}

function groupSelectors(selectors) {
  const filteredSelectors = [];
  const plainSelectors = [];
  for (const selector of selectors) {
    if (selector.some(isFilter)) filteredSelectors.push(selector);
    else plainSelectors.push(selector);
  }
  return [plainSelectors, filteredSelectors];
}

function withAdapter(options = {}) {
  return options.adapter ? options : { ...options, adapter: defaultAdapter };
}

function is(element, selector, options = {}) {
  return some([element], selector, options);
}

function some(elements, selector, options = {}) {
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

function filter(selector, elements, options = {}) {
  return filterParsed(parse(selector), elements, withAdapter(options));
}

function filterParsed(selector, elements, options) {
  if (elements.length === 0) return [];
  const opts = withAdapter(options);
  const [plainSelectors, filteredSelectors] = groupSelectors(selector);
  let found;
  if (plainSelectors.length) {
    const filtered = filterElements(elements, plainSelectors, opts);
    if (filteredSelectors.length === 0) return filtered;
    if (filtered.length) found = new Set(filtered);
  }
  for (
    let i = 0;
    i < filteredSelectors.length &&
    (found ? found.size : 0) !== elements.length;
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
        if (i === filteredSelectors.length - 1) return filtered;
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

function select(selector, root, options = {}, limit = Infinity) {
  if (typeof selector === 'function') {
    return find(root, selector, limit, withAdapter(options).adapter);
  }
  const opts = withAdapter(options);
  const [plain, filtered] = groupSelectors(parse(selector));
  const results = filtered.map(sel =>
    findFilterElements(root, sel, opts, true, limit),
  );
  if (plain.length) results.push(findElements(root, plain, opts, limit));
  if (results.length === 0) return [];
  if (results.length === 1) return results[0].slice(0, limit);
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
  if (
    sub.length === 0 &&
    !Array.isArray(root) &&
    queryForSelector &&
    selector.length > filterIndex + 1 &&
    isTraversal(selector[filterIndex + 1])
  ) {
    root = DomUtils.getChildren(root);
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
  if (result.length === 0 || selector.length === filterIndex + 1) return result;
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

exports.is = is;
exports.some = some;
exports.filter = filter;
exports.select = select;
