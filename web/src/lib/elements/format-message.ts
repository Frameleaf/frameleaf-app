import { TYPE, type MessageFormatElement } from '@formatjs/icu-messageformat-parser';
import { printAST } from '@formatjs/icu-messageformat-parser/printer.js';
import { IntlMessageFormat, type FormatXMLElementFn, type PrimitiveType } from 'intl-messageformat';

export type InterpolationValues = Record<string, PrimitiveType | FormatXMLElementFn<unknown>>;

export interface FormattedMessagePart {
  message: string;
  tag?: string;
}

type SegmentFormatter = (values: InterpolationValues) => FormattedMessagePart | FormattedMessagePart[];
type TagRegistry = Record<string, FormatXMLElementFn<unknown>>;

/** Re-encodes literal text as ICU source so apostrophes and syntax characters survive re-parsing. */
const quoteIcuLiteral = (text: string): string =>
  text.replaceAll("'", "''").replaceAll(/[{}<>]/g, (token) => `'${token}'`);

/**
 * Rewrites branch ASTs so caller-supplied interpolation placeholders remain unexpanded ICU tokens
 * during branch selection, preventing untrusted values from injecting markup or ICU syntax.
 */
const deferBranchArguments = (nodes: MessageFormatElement[]): MessageFormatElement[] =>
  nodes.map((node) => {
    switch (node.type) {
      case TYPE.literal: {
        return { ...node, value: quoteIcuLiteral(node.value) };
      }
      case TYPE.argument:
      case TYPE.number:
      case TYPE.date:
      case TYPE.time: {
        return { type: TYPE.literal, value: printAST([node]) };
      }
      case TYPE.plural:
      case TYPE.select: {
        const nextOptions = Object.fromEntries(
          Object.entries(node.options).map(([branchKey, branch]) => [
            branchKey,
            { ...branch, value: deferBranchArguments(branch.value) },
          ]),
        );
        return { ...node, options: nextOptions };
      }
      case TYPE.tag: {
        return { ...node, children: deferBranchArguments(node.children) };
      }
      default: {
        return node;
      }
    }
  });

/** Registers pass-through XML serializers for every tag nested inside a plural or select node. */
const extractNestedTagSerializers = (nodes: MessageFormatElement[], registry: TagRegistry = {}): TagRegistry => {
  for (const node of nodes) {
    if (node.type === TYPE.tag) {
      const tagName = node.value;
      registry[tagName] = (...chunks) => `<${tagName}>${chunks.join('')}</${tagName}>`;
      extractNestedTagSerializers(node.children, registry);
    } else if (node.type === TYPE.plural || node.type === TYPE.select) {
      for (const branch of Object.values(node.options)) {
        extractNestedTagSerializers(branch.value, registry);
      }
    }
  }
  return registry;
};

/**
 * Builds a lazily compiled ICU formatter that splits tagged messages into structured segments
 * while keeping all caller-supplied interpolation values strictly plain text.
 */
export function createMessageFormatter(message: string, locale: string) {
  const compileLeafSegment = (node: MessageFormatElement) => {
    const tag = node.type === TYPE.tag ? node.value : undefined;
    const astSlice = node.type === TYPE.tag ? node.children : [node];
    const compiled = new IntlMessageFormat(astSlice, locale, undefined, { ignoreTag: true });

    return (values: InterpolationValues): FormattedMessagePart => ({
      tag,
      message: compiled.format(values) as string,
    });
  };

  const compileSegment = (node: MessageFormatElement): SegmentFormatter => {
    if (node.type !== TYPE.plural && node.type !== TYPE.select) {
      return compileLeafSegment(node);
    }

    const tagSerializers = extractNestedTagSerializers([node]);
    const [deferredNode] = deferBranchArguments([node]);
    const branchSelector = new IntlMessageFormat([deferredNode], locale, undefined, { ignoreTag: true });

    return (values: InterpolationValues): FormattedMessagePart[] => {
      const selectedTemplate = branchSelector.format({ ...values, ...tagSerializers }) as string;
      const selectedAst = new IntlMessageFormat(selectedTemplate, locale, undefined, { ignoreTag: false }).getAst();
      return selectedAst.map((part) => compileLeafSegment(part)(values));
    };
  };

  // Defer AST parsing until invocation so syntax errors route through the caller's fallback path.
  let compiledSegments: SegmentFormatter[] | undefined;

  return (values: InterpolationValues): FormattedMessagePart[] => {
    compiledSegments ??= new IntlMessageFormat(message, locale, undefined, { ignoreTag: false })
      .getAst()
      .map((node) => compileSegment(node));

    const output: FormattedMessagePart[] = [];
    for (const formatSegment of compiledSegments) {
      const formatted = formatSegment(values);
      if (Array.isArray(formatted)) {
        output.push(...formatted);
      } else {
        output.push(formatted);
      }
    }
    return output;
  };
}
