import { createElement, type ReactNode } from 'react';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const STYLE_TAG = 'style';

const SVG_ATTRIBUTE_NAME_MAP: Readonly<Record<string, string>> = {
  'xmlns:xlink': 'xmlnsXlink',
  'xlink:href': 'xlinkHref',
  'xlink:show': 'xlinkShow',
  'xlink:role': 'xlinkRole',
  'xlink:title': 'xlinkTitle',
  'xlink:actuate': 'xlinkActuate',
  'xlink:arcrole': 'xlinkArcrole',
  'xlink:type': 'xlinkType',
  'xml:space': 'xmlSpace',
  'xml:lang': 'xmlLang',
  'xml:base': 'xmlBase',
  'pointer-events': 'pointerEvents',
  'stroke-width': 'strokeWidth',
  'stroke-linecap': 'strokeLinecap',
  'stroke-linejoin': 'strokeLinejoin',
  'stroke-dasharray': 'strokeDasharray',
  'stroke-dashoffset': 'strokeDashoffset',
  'stroke-opacity': 'strokeOpacity',
  'stroke-miterlimit': 'strokeMiterlimit',
  'fill-opacity': 'fillOpacity',
  'fill-rule': 'fillRule',
  'clip-path': 'clipPath',
  'clip-rule': 'clipRule',
  'color-interpolation-filters': 'colorInterpolationFilters',
  'vector-effect': 'vectorEffect',
  'text-anchor': 'textAnchor',
  'dominant-baseline': 'dominantBaseline',
  'alignment-baseline': 'alignmentBaseline',
  'baseline-shift': 'baselineShift',
  'font-family': 'fontFamily',
  'font-size': 'fontSize',
  'font-weight': 'fontWeight',
  'font-style': 'fontStyle',
  'letter-spacing': 'letterSpacing',
  'word-spacing': 'wordSpacing',
  'paint-order': 'paintOrder',
  'stop-color': 'stopColor',
  'stop-opacity': 'stopOpacity',
  'flood-color': 'floodColor',
  'flood-opacity': 'floodOpacity',
  'marker-start': 'markerStart',
  'marker-mid': 'markerMid',
  'marker-end': 'markerEnd',
  'shape-rendering': 'shapeRendering',
  'text-rendering': 'textRendering',
  'image-rendering': 'imageRendering',
  'color-interpolation': 'colorInterpolation',
  'writing-mode': 'writingMode',
  'unicode-bidi': 'unicodeBidi',
  tabindex: 'tabIndex',
  readonly: 'readOnly',
  contenteditable: 'contentEditable',
  crossorigin: 'crossOrigin',
};

function mapAttributeName(name: string): string {
  return Object.hasOwn(SVG_ATTRIBUTE_NAME_MAP, name) ? SVG_ATTRIBUTE_NAME_MAP[name] : name;
}

function splitStyleDeclarations(style: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let parenDepth = 0;
  for (let index = 0; index < style.length; index++) {
    const ch = style[index];
    if (quote) {
      if (ch === quote && style[index - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === '\'') {
      quote = ch;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth--;
    } else if (ch === ';' && parenDepth === 0) {
      parts.push(style.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(style.slice(start));
  return parts;
}

function styleStringToObject(style: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const declaration of splitStyleDeclarations(style)) {
    const separator = declaration.indexOf(':');
    if (separator === -1) continue;
    const rawKey = declaration.slice(0, separator).trim();
    const value = declaration.slice(separator + 1).trim();
    if (rawKey === '' || value === '') continue;
    const key = rawKey.startsWith('--')
      ? rawKey
      : rawKey.replaceAll(/-([a-z])/g, (_, character: string) => character.toUpperCase());
    result[key] = value;
  }
  return result;
}

function attributesToProps(element: Element, key: string): Record<string, unknown> {
  const props: Record<string, unknown> = { key };
  for (const attribute of element.attributes) {
    if (attribute.name === 'class') {
      props.className = attribute.value;
    } else if (attribute.name === 'style') {
      props.style = styleStringToObject(attribute.value);
    } else {
      props[mapAttributeName(attribute.name)] = attribute.value;
    }
  }
  return props;
}

interface KeyCounter {
  value: number;
}

function domNodeToReact(
  node: Node,
  portalContent: ReadonlyMap<Element, ReactNode>,
  counter: KeyCounter
): ReactNode {
  if (node.nodeType === TEXT_NODE) {
    return node.textContent;
  }
  if (node.nodeType !== ELEMENT_NODE) {
    return null;
  }
  const element = node as Element;
  const props = attributesToProps(element, `n${counter.value++}`);

  const spliced = portalContent.get(element);
  if (spliced !== undefined) {
    return createElement(element.localName, props, spliced);
  }

  if (element.localName === STYLE_TAG) {
    const cssText = element.textContent ?? '';
    // Under HTML5 parsing rules, `<style>` inside `<svg>` is parsed in
    // foreign-content DATA state (not HTML RAWTEXT), while React's
    // `renderToString` writes `<style>` children unescaped. Entity-encoding
    // `&` and `<` prevents `</svg>`, `</style>`, and `<script>` breakouts
    // while the HTML5 parser decodes them back into the CSS text node.
    const safeCss =
      element.namespaceURI === 'http://www.w3.org/2000/svg'
        ? cssText.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
        : cssText.replaceAll(/<\/(style)/gi, String.raw`<\/$1`);
    props.dangerouslySetInnerHTML = { __html: safeCss };
    return createElement(element.localName, props);
  }

  const children = convertChildNodes(element.childNodes, portalContent, counter);
  return children.length > 0
    ? createElement(element.localName, props, children)
    : createElement(element.localName, props);
}

function convertChildNodes(
  childNodes: NodeListOf<ChildNode>,
  portalContent: ReadonlyMap<Element, ReactNode>,
  counter: KeyCounter
): ReactNode[] {
  const result: ReactNode[] = [];
  for (const childNode of childNodes) {
    const child = domNodeToReact(childNode, portalContent, counter);
    if (child != null && child !== '') {
      result.push(child);
    }
  }
  return result;
}

export function hostChildrenToReact(
  host: Element,
  portalContent: ReadonlyMap<Element, ReactNode>
): ReactNode[] {
  return convertChildNodes(host.childNodes, portalContent, { value: 0 });
}
