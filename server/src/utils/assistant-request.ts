import type { AssistantActionTool } from 'src/utils/assistant-action.js';

/**
 * FL-986: a question that asks for a change ("make an album of the lake trip called Lake 2026") rather
 * than a search. The rules read the verb, the names it carries and what the change is about; the
 * assistant then searches for `about` and the client proposes the change for what was found, through the
 * action journal, which changes nothing until the person confirms.
 */
export type AssistantRequest = {
  tool: AssistantActionTool;
  arguments: { name?: string; album?: string; tags?: string[]; person?: string; title?: string; song?: string };
  /** What to search for; `null` when the question means the items already on screen ("these"). */
  about: string | null;
};

// ponytail: English rules only, like the search rules; a planner model reading requests replaces this
const THESE =
  /^(?:(?:all|all of|each of|every one of)\s+)?(?:these|those|them|this|it|the results?)(?:\s+(?:photos?|pictures?|pics|images?|videos?|items?|ones|results?))?$/i;

const LEADING_QUOTES = new Set(['"', "'", '“', '”', '‘', '’']);
const TRAILING_PUNCTUATION = new Set(['"', "'", '“', '”', '‘', '’', '.', '!', '?']);

const clean = (value: string | undefined) => {
  if (!value) {
    return;
  }
  const trimmed = value.trim();
  let start = 0;
  let end = trimmed.length;
  while (start < end && LEADING_QUOTES.has(trimmed[start])) {
    start += 1;
  }
  while (end > start && TRAILING_PUNCTUATION.has(trimmed[end - 1])) {
    end -= 1;
  }
  return trimmed.slice(start, end).trim() || undefined;
};

const about = (value: string | undefined) => {
  const text = clean(value);
  return !text || THESE.test(text) ? null : text;
};

/**
 * A bare verb ("favourite …", "lock …", "tag …") is a request only when what follows clearly points at
 * items; otherwise "favorite photos of mom" or "lock screen wallpapers" are searches.
 */
const POINTED = String.raw`(?:these|those|them|this|it|the|my|our|all|every|each)\b`;

const NAMED = String.raw`(?:\s+(?:called|named|titled)\s+(?<name>.+?))?`;
const SONG = String.raw`(?:\s+(?:to|with)\s+the\s+song\s+(?<song>.+?))?`;

const albumName = ({ name }: Record<string, string | undefined>, subject: string | null) => {
  const given = clean(name) ?? subject?.replace(/^(?:the|my)\s+/i, '');
  return given ? { name: (given[0].toUpperCase() + given.slice(1)).slice(0, 200) } : {};
};

const albumArgument = ({ album }: Record<string, string | undefined>) => {
  const name = clean(album);
  return name ? { album: name } : {};
};

/** Each rule: the tool, its pattern and how the named groups become arguments. Order matters. */
const RULES: {
  tool: AssistantActionTool;
  pattern: RegExp;
  arguments?: (groups: Record<string, string | undefined>, subject: string | null) => AssistantRequest['arguments'];
}[] = [
  {
    tool: 'make_movie',
    pattern: new RegExp(
      String.raw`^(?:make|create)\s+(?:me\s+)?a\s+(?:movie|film)\s+(?:of|from|with|out of|about)\s+(?<about>.+?)${NAMED}${SONG}$`,
      'i',
    ),
    arguments: ({ name, song }) => {
      const title = clean(name)?.slice(0, 80);
      const chosen = clean(song);
      return { ...(title && { title }), ...(chosen && { song: chosen }) };
    },
  },
  {
    tool: 'create_album',
    pattern: new RegExp(
      String.raw`^(?:make|create|start)\s+(?:me\s+)?(?:an|a new)\s+album\s+(?:of|from|with|for)\s+(?<about>.+?)${NAMED}$`,
      'i',
    ),
    arguments: albumName,
  },
  {
    tool: 'create_album',
    pattern: new RegExp(
      String.raw`^(?:make|create|start)\s+(?:me\s+)?(?:an|a|a new)\s+album\s+(?:called|named|titled)\s+(?<name>.+?)(?:\s+(?:of|from|with|for)\s+(?<about>.+))?$`,
      'i',
    ),
    arguments: albumName,
  },
  {
    tool: 'create_album',
    pattern: new RegExp(String.raw`^(?:add|put)\s+(?<about>.+?)\s+(?:to|in|into)\s+a\s+new\s+album${NAMED}$`, 'i'),
    arguments: albumName,
  },
  {
    tool: 'favourite',
    pattern: new RegExp(
      String.raw`^(?:(?:favou?rite|heart)\s+(?<about>${POINTED}.*)|(?:add|put)\s+(?<about2>.+?)\s+(?:to|in|into)\s+(?:my\s+|the\s+)?favou?rites)$`,
      'i',
    ),
  },
  {
    tool: 'move_to_locked',
    pattern: new RegExp(
      String.raw`^(?:lock\s+(?<about>${POINTED}.*)|(?:move|put|add)\s+(?<about2>.+?)\s+(?:to|in|into)\s+(?:my\s+|the\s+)?locked(?:\s+folder)?)$`,
      'i',
    ),
  },
  {
    // "to the album X" first, so an "in" earlier in what is asked for stays part of it ("Emma in Paris")
    tool: 'add_to_album',
    pattern: /^(?:add|put)\s+(?<about>.+?)\s+(?:to|in|into)\s+(?:the\s+|my\s+)?album\s+(?<album>.+)$/i,
    arguments: albumArgument,
  },
  {
    tool: 'add_to_album',
    pattern:
      /^(?:add|put)\s+(?<about>.+?)\s+(?:to|in|into)\s+(?:the\s+|my\s+)?(?:album\s+)?(?<album>.+?)(?:\s+album)?$/i,
    arguments: albumArgument,
  },
  {
    tool: 'tag',
    pattern: new RegExp(String.raw`^(?:tag|label)\s+(?<about>${POINTED}.*?)\s+(?:as|with)\s+(?<tags>.+)$`, 'i'),
    arguments: ({ tags }) => {
      // a quoted name is one tag, whatever it holds ("Tom and Jerry", 'Tom and Jerry'); an apostrophe
      // inside a word (Mom's) is not a quote
      const names = (tags ?? '')
        .matchAll(
          /["“]([^"“”]*)["”]|(?<![\p{L}\p{N}])['‘]([^'‘’]*)['’](?![\p{L}\p{N}])|[^,"“”'‘’]+(?:['’][\p{L}\p{N}][^,"“”'‘’]*)*/gu,
        )
        .flatMap(([part, double, single]) => {
          const quoted = double ?? single;
          return quoted === undefined ? part.split(/\s+and\s+/i) : [quoted];
        })
        .map((tag) => clean(tag))
        .filter((tag): tag is string => !!tag)
        .take(5)
        .toArray();
      return names.length > 0 ? { tags: names } : {};
    },
  },
  {
    tool: 'cull',
    pattern:
      /^(?:cull|thin out|tidy(?: up)?|clean up)\s+(?:the\s+|my\s+)?bursts?(?:\s+(?:in|of|from)\s+(?<about>.+))?$/i,
  },
  {
    tool: 'share_with',
    pattern: /^share\s+(?<about>.+?)\s+with\s+(?<person>.+)$/i,
    arguments: ({ person }) => {
      const name = clean(person);
      return name ? { person: name } : {};
    },
  },
];

/** The arguments a tool cannot be proposed without. */
const REQUIRED: Partial<Record<AssistantActionTool, keyof AssistantRequest['arguments']>> = {
  create_album: 'name',
  add_to_album: 'album',
  tag: 'tags',
  share_with: 'person',
};

const TRAILING_REQUEST_CHARS = new Set([' ', '\t', '\n', '\r', '.', '!', '?', ',']);

const stripTrailingPolite = (value: string): string => {
  let end = value.length;
  while (end > 0) {
    if (TRAILING_REQUEST_CHARS.has(value[end - 1])) {
      end -= 1;
      continue;
    }
    if (end >= 6 && value.slice(end - 6, end).toLowerCase() === 'please' && (end === 6 || !/\w/.test(value[end - 7]))) {
      end -= 6;
      continue;
    }
    break;
  }
  return value.slice(0, end);
};

/** The change a question asks for, or nothing when it is a search. */
export const readAssistantRequest = (question: string): AssistantRequest | undefined => {
  const text = stripTrailingPolite(
    question
      .trim()
      .replaceAll(/\s+/g, ' ')
      .replace(/^(?:please|can you|could you|would you)\s+/i, ''),
  );
  for (const rule of RULES) {
    const groups = rule.pattern.exec(text)?.groups;
    if (!groups) {
      continue;
    }
    const subject = about(groups.about ?? groups.about2);
    const args = rule.arguments?.(groups, subject) ?? {};
    const required = REQUIRED[rule.tool];
    if (required && args[required] === undefined) {
      return;
    }
    return { tool: rule.tool, arguments: args, about: subject };
  }
};
