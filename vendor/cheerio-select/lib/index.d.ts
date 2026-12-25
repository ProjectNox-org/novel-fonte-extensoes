import type { Options as CSSSelectOptions } from 'css-select';
import type { AnyNode, Document, Element } from 'domhandler';
export type Options = CSSSelectOptions<AnyNode, Element>;
export type Filter =
  string | ((element: Element, idx: number, elems: Element[]) => boolean);
export declare function is(
  element: AnyNode,
  selector: Filter,
  options?: Options,
): boolean;
export declare function some(
  elements: AnyNode[],
  selector: Filter,
  options?: Options,
): boolean;
export declare function filter(
  selector: string,
  elements: AnyNode[],
  options?: Options,
): Element[];
export declare function select(
  selector: Filter,
  root: Document | Document[] | AnyNode | AnyNode[],
  options?: Options,
  limit?: number,
): Element[];
