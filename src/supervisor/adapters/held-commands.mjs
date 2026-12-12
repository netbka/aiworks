// The commands of a bash line whose name is held: a variable, a substitution or another word the audit of AGY's command
// lines (agy.mjs) cannot read. Such a command passes only where the words that could name its subcommand are read, or can
// hold no denied name; a word that cannot be read ($x, $(echo push), ${x:-push}, {push,y}, pu?h) is read as the denied
// word it may come to, so the audit's own rules deny the line.
//
// The line is read in one forward scan, as bash splits it into commands and words: quotes, escapes, $'...', $"...",
// substitutions at any depth, arithmetic, case arms, redirections wherever they stand, assignments, functions and
// here-documents. Text that bash would refuse is read on as well as it goes, never skipped. cmd's and PowerShell's forms
// of a held name count as one where they differ (%g%, !g!, %f, & (gcm git), & $g.Source).

/** bash's ANSI-C escapes, as they stand in $'...'. */
export const ANSI_ESCAPE = /\\(x[0-9a-f]{1,2}|u[0-9a-f]{1,4}|U[0-9a-f]{1,8}|[0-7]{1,3}|c[\s\S]|[\s\S])/gi;
const ANSI_CONTROL = { a: 7, b: 8, e: 27, E: 27, f: 12, n: 10, r: 13, t: 9, v: 11 };
export const ansiChar = (escape, code) => {
  const point = /^[xuU]/.test(code) ? parseInt(code.slice(1), 16) : /^[0-7]/.test(code) ? parseInt(code, 8)
    : code[0] === 'c' && code.length === 2 ? code.charCodeAt(1) & 31 : ANSI_CONTROL[code] ?? code.codePointAt(0);
  return point <= 0x10ffff ? String.fromCodePoint(point) : '\0';
};

// A word is a list of parts: strings, read as bash passes them on, and what cannot be read: ONE character ([ab]), WHOLE,
// text that stays in the word ("$x", *), and SPLIT, text that may also hold blanks and so start a new word ($x, $(cmd),
// {a,b}, "$@").
const ONE = 0;
const WHOLE = 1;
const SPLIT = 2;
// What every held name has one of; a line without them holds none.
const HOLDS = /[$\x60%!@{*?[(]/;
// Past this many substitutions inside one another the line is denied unread.
const DEPTH = 32;
// A held name's words are read up to its subcommand, at most this many (32 Git options with their values, and more).
const WORDS = 80;

// cmd's variables and for-variables, forfiles' @file and xargs' {} (HELD in agy.mjs has bash's and PowerShell's as well).
const FOREIGN = /%[^%\s:]+(?::[^%\n]*)?%|![^!\s:]+(?::[^!\n]*)?!|%%?(?:~[a-z$:]*)?[a-z0-9*](?![\w%])|@(?:file|fname|ext|path|relpath)\b|\{\}/iy;
const PLAIN = /[\w.\/:,+-]+/y;
const VARIABLE = /\$(?:[A-Za-z_]\w*(?::[A-Za-z_]\w*)?|[0-9@*_-])/y;
// A blank, unless the line names IFS itself (IFS=, unset IFS) and may empty it.
const BLANK_VARIABLE = /\$(?:IFS\b|\{IFS\})/y;
const IFS_NAMED = /(?<![${\w])IFS\b/;
// $?, $#, $$, $! and ${#x} are numbers, which name nothing.
const NUMBER = /\$(?:[?#$!]|\{#\w*(?:\[[@*]\])?\})/y;
const BRACES = /\{(?:[^\s{}]|\{[^\s{}]*\})*?(?:,|\.\.)/y;
// A brace list of plain words ({git,}), which is read as one part.
const PLAIN_BRACES = /\{(?=[^\s{}"'$\x60\\]*?(?:,|\.\.))[^\s{}"'$\x60\\]*\}/y;
// [...], which a ] right after its [ or [! and one in a class ([:alpha:], [=a=], [.a.]) do not end. A longer one counts as any text.
const BRACKET_GLOB = /\[[!^]?\]?(?:\[:\w*:\]|\[=[^\]\s]=\]|\[\.[^\]\s]\.\]|\\\S|"[^"$\x60\\]*"|'[^']*'|[^\]\\\s;&|<>(){}\x60"']){0,64}\]/y;
const ASSIGNED = /^[A-Za-z_]\w*(?:\[.*)?\+?$/s;
const PLAIN_QUOTES = /\$\{!?(?:\w+|[@*#?$!-]):?[-=?+]/y;
// A variable at the end of a piece of a word, with the quote after it.
const LAST_VARIABLE = /(?<!\\)(?:\\\\)*\$([A-Za-z_]\w*)"?$/;
// PowerShell's "`n" as a whole word ($lines -join "`n"), which is no backtick of bash's.
const LINE_FEEDS = /"(?:\x60[nrt0])+"(?=[\s;,)}]|$)/y;
const MEMBERS = /(?:\.[A-Za-z_]\w*)+/y;

// Words after which a command starts, and the commands that run the command after their options (as commandAt in agy.mjs
// reads them), each with its options that take no value; after any other one the next word may be its value or the
// command, and is read as both.
const STARTERS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', 'coproc', 'call', '.']);
const RUNNERS = new Map(Object.entries({ sudo: '-[AbEHiKknSs]', doas: '-[ns]', nohup: '', time: '-p', env: '-[0iv]', command: '-p', builtin: '',
  exec: '-[cl]', eval: '', watch: '-[bcdegtx]', wsl: '', nice: '', ionice: '-t', stdbuf: '', setsid: '-[cfw]', timeout: '-v', start: '',
  xargs: '-[0oprtx]' })
  .map(([name, options]) => [name, new RegExp(`^(?:--|--[a-z-]+=.*|-[A-Za-z]?\\d+[a-z]?${options && `|${options}`})$`, 's')]));
const RUNNER_NAMES = ['', ...RUNNERS.keys()];
const FIND_RUNS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
// Programs that run the commands they are given as text, each quoted word of theirs read as a line of its own, as the shell
// passes it on: shells, wherever one is named (docker exec x sh -c '...'), save as an argument of a command that only reads
// (QUIET); and others as the command's own program, some only with an option for it. So does a held command with an option
// ending in c ($sh -c '...').
const SHELL = /^(?:powershell|pwsh|bash|sh|zsh|dash|ksh|wsl|cmd)$/i;
// The shells whose first word is a command only after an option with a c, and a script's path otherwise (bash "$f" "$a").
const SCRIPT_SHELL = /^(?:bash|sh|zsh|dash|ksh)$/i;
const COMMAND_OPTION = /^-[a-z]*c[a-z]*$/i;
// Their options that take a value.
const SHELL_VALUES = /^(?:[-+][a-z]*o|--rcfile|--init-file)$/i;
const SHELL_WORD = /^(?:eval|source|\.)$/;
const STRING_RUNNER = /^(?:eval|watch|su|runas|tmux|parallel|schtasks|wmic|forfiles|trap|iex|invoke-\w+|start-(?:process|job)|new-scheduledtaskaction)$/i;
const STRING_OPTION = /^(?:script|env|npx|npm)$/i;
const QUIET = /^(?:[ef]?grep|rg|echo|printf|git|ls|cat|which|type|pgrep|ps|head|tail|wc)$/i;
// PowerShell's operators: ($a -eq $b), { $_ -like $b }, ($a * $b) and for ($i = 0; $i -lt $n; ...) run neither value.
const OPERATOR = /^(?:[-+*\/%]|-(?:[ci]?(?:eq|ne|gt|lt|ge|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split)|is|isnot|as|join|and|or|xor|band|bor))$/i;

/** `parts` with the strings next to each other as one, and at most three SPLIT: a name, its subcommand and its second word. */
function merged(parts) {
  const out = [];
  let run = '';
  for (const part of parts) {
    if (typeof part === 'string') run += part;
    else {
      if (run) out.push(run);
      run = '';
      if (part !== SPLIT || out.at(-1) !== SPLIT || out.at(-2) !== SPLIT || out.at(-3) !== SPLIT) out.push(part);
    }
  }
  if (run) out.push(run);
  return out;
}
/** The word's text, or null where a part of it cannot be read. */
const textOf = (word) => (word.parts.length === 1 && typeof word.parts[0] === 'string' ? word.parts[0]
  : word.parts.every((part) => typeof part === 'string') ? word.parts.join('') : null);
/** Whether `parts`, in lower case, may come to `text` (at most 30 characters): the places reached in it, as bits. */
function matches(parts, text) {
  const all = 2 ** (text.length + 1) - 1;
  let places = 1;
  for (const part of parts) {
    let next = 0;
    if (part === ONE) next = (places << 1) & all;
    else if (typeof part !== 'string') next = all & ~((places & -places) - 1);
    else for (let at = 0; at <= text.length; at++) if (places & (1 << at) && text.startsWith(part, at)) next |= 1 << (at + part.length);
    if (!next) return false;
    places = next;
  }
  return (places & (1 << text.length)) !== 0;
}
/** cmd's caret is no part of a name, and case does not matter (as in the rules). */
const lower = (parts) => parts.map((part) => (typeof part === 'string' ? part.replaceAll('^', '').toLowerCase() : part));
/** What a word's first word may be: past a part that may hold a blank, anything. */
const firstWord = (word) => {
  const cut = word.parts.indexOf(SPLIT);
  return lower(cut < 0 ? word.parts : word.parts.slice(0, cut + 1));
};

/**
 * The words that may start inside `word`, after each part of it that may hold a blank ($g$x'push'), each with the words
 * after it (`rest`; two of them where another such part follows, which is enough for a subcommand and its second word).
 */
function* startsIn(word, rest, named = () => true) {
  for (let at = word.parts.indexOf(SPLIT); at >= 0 && at + 1 < word.parts.length;) {
    const next = word.parts.indexOf(SPLIT, at + 1);
    if (named(at)) yield [{ ...word, parts: word.parts.slice(at + 1, next < 0 ? undefined : next + 1) }, ...rest.slice(0, next < 0 ? WORDS : 2)];
    at = next;
  }
}

const NAMES = ['git', 'gh', 'npm', 'npx', 'pnpm', 'yarn'].flatMap((name) => [name, `${name}.exe`, `${name}.cmd`]);
/** The parts of a command's name past its last path separator. */
function baseOf(word) {
  for (let index = word.parts.length - 1; index >= 0; index--) {
    const part = word.parts[index];
    const cut = typeof part === 'string' ? Math.max(part.lastIndexOf('/'), part.lastIndexOf('\\')) : -1;
    if (cut >= 0) return [part.slice(cut + 1), ...word.parts.slice(index + 1)].filter((item) => item !== '');
  }
  return word.parts;
}

/**
 * Reads `text` as bash does (`double`: as a here-document's, whose substitutions alone run) and gives `state` (see
 * heldCommands) its held commands, or sets `deep` past DEPTH.
 */
function scan(text, depth, state, double = false) {
  const n = text.length;
  let i = 0;
  // The here-documents whose text starts at the next line, and those of the whole text (see bodies).
  let heres = [];
  const taken = [];
  const lastBracket = text.lastIndexOf(']');
  let lastLines = null;
  // Where each ( closes, by the brackets alone (-1: nowhere), read once, for arithmetic.
  let closers = null;
  const closerOf = (at) => {
    if (!closers) {
      closers = new Int32Array(n).fill(-1);
      const open = [];
      for (let k = 0; k < n; k++) {
        if (text[k] === '(') open.push(k);
        else if (text[k] === ')' && open.length) closers[open.pop()] = k;
      }
    }
    return closers[at];
  };
  const sticky = (pattern, at = i) => {
    pattern.lastIndex = at;
    return pattern.test(text) ? pattern.lastIndex : -1;
  };
  const deeper = () => {
    if (depth < DEPTH) return true;
    state.deep = true;
    i = n;
    return false;
  };
  /** `read` one level further in. */
  const within = (read) => {
    depth++;
    if (deeper()) read();
    depth--;
  };
  // Whether the text read is a here-document's, where a backtick's \" stays as it is.
  let here = double;
  const nested = (body, quoted = false) => {
    const key = `${depth} ${quoted} ${body}`;
    if (!deeper() || state.scanned.has(key)) return;
    state.scanned.add(key);
    scan(body, depth + 1, state, quoted);
  };
  /** The end of the arithmetic ((...)) that opens at `at`, or -1: its brackets close together and hold no quote or escape. */
  const sumEnd = (at) => {
    const outer = closerOf(at);
    if (outer < 0 || closerOf(at + 1) !== outer - 1) return -1;
    return /['"\\]/.test(text.slice(at, outer)) ? -1 : outer + 1;
  };
  const sum = (end) => {
    within(() => {
      while (i < end) {
        if (text[i] === '$' || text[i] === '\x60') expansion([], true);
        else i++;
      }
    });
  };
  const backtick = (parts, quoted) => {
    let end = i + 1;
    while (end < n && text[end] !== '\x60') end += text[end] === '\\' ? 2 : 1;
    const body = text.slice(i + 1, end).replace(quoted && !here ? /\\([$\x60\\"])/g : /\\([$\x60\\])/g, '$1');
    i = Math.min(end + 1, n);
    nested(body);
    parts.push(quoted ? WHOLE : SPLIT);
  };
  /** ${...}, from its $: its operand's substitutions run, also those in a '...' or $'...' that bash reads once more. */
  const parameter = (parts, quoted) => {
    const plain = quoted && sticky(PLAIN_QUOTES) >= 0;
    const start = i;
    i += 2;
    if (/[\s|]/.test(text[i] ?? '')) commands('}');
    else {
      while (i < n && text[i] !== '}') {
        const c = text[i];
        if (c === '\\') i += 2;
        else if (c === '"') doubleQuoted([]);
        else if (c === "'" && !plain) nested(single(), true);
        else if (c === '$' && text[i + 1] === "'" && !plain) nested(ansi(), true);
        else if (c === '$' && text[i + 1] === '"') i++;
        else if (c === '$' || c === '\x60') expansion([], quoted);
        else i++;
      }
      i++;
    }
    parts.push(quoted && !/^\$\{[^}]*@/.test(text.slice(start, Math.min(i, start + 256))) ? WHOLE : SPLIT);
  };
  /** '...' from its quote, and $'...' from its $: their text. */
  const single = () => {
    const end = text.indexOf("'", i + 1);
    const body = text.slice(i + 1, end < 0 ? n : end);
    i = end < 0 ? n : end + 1;
    return body;
  };
  const ansi = () => {
    let end = i + 2;
    while (end < n && text[end] !== "'") end += text[end] === '\\' ? 2 : 1;
    const body = text.slice(i + 2, end).replace(ANSI_ESCAPE, (escape, code) => (code.length > 1 || /[0-7abeEfnrtv\\'"?]/.test(code)
      ? ansiChar(escape, code) : escape));
    i = Math.min(end + 1, n);
    return body;
  };
  /** A $ or a backtick, and what it expands to. */
  const expansion = (parts, quoted) => {
    if (text[i] === '\x60') return backtick(parts, quoted);
    let end = sticky(NUMBER);
    if (end >= 0) parts.push('0');
    else if (text[i + 1] === '(') {
      end = text[i + 2] === '(' ? sumEnd(i + 1) : -1;
      if (end >= 0) {
        i += 3;
        sum(end);
        parts.push('0');
      } else {
        i += 2;
        within(() => commands(')'));
        parts.push(quoted ? WHOLE : SPLIT);
      }
      return;
    } else if (text[i + 1] === '{') {
      within(() => parameter(parts, quoted));
      return;
    } else if ((end = sticky(VARIABLE)) >= 0) parts.push(quoted && text[i + 1] !== '@' ? WHOLE : SPLIT);
    else {
      parts.push('$');
      end = i + 1;
    }
    i = end;
  };
  /** The text of a double-quoted string, from its quote to the one that closes it. */
  const doubleQuoted = (parts, open = true) => {
    if (open) i++;
    let from = i;
    const flush = () => {
      if (i > from) parts.push(text.slice(from, i));
    };
    while (i < n && !(open && text[i] === '"')) {
      const c = text[i];
      const foreign = c === '%' || c === '!' ? sticky(FOREIGN) : -1;
      if (c === '\\' || c === '$' || c === '\x60' || foreign >= 0) {
        flush();
        if (foreign >= 0) {
          parts.push(WHOLE);
          i = foreign;
        } else if (c === '\\') {
          if (text[i + 1] === '\n') from = i += 2;
          else {
            parts.push('$\x60"\\'.includes(text[i + 1] ?? ' ') ? text[i + 1] : text.slice(i, i + 2));
            i += 2;
          }
        } else expansion(parts, true);
        from = i;
      } else i++;
    }
    i = Math.min(i, n);
    flush();
    if (open) i++;
  };
  /**
   * The word at `i`, or null where an operator or a blank stands there: { parts, quoted, assigned, listed, raw, passed }, `raw` its
   * text as written and `passed` that text after quote removal, with its expansions as written.
   */
  const readWord = () => {
    const start = i;
    const parts = [];
    let quoted = false;
    let assigned = false;
    let read = true;
    let passed = '';
    // The variable that the text so far ends in: what is glued to it after a quote is no part of its name ("$b"p).
    let last = '';
    // Whether a brace list holds more than plain words ({"$g",}).
    let listed = false;
    while (i < n && read) {
      const c = text[i];
      const at = i;
      let given = null;
      const plain = sticky(PLAIN);
      if (plain >= 0) {
        parts.push(text.slice(i, plain));
        i = plain;
      } else if (c === '\\') {
        if (text[i + 1] === '\n') i += 2;
        else if (text[i + 1] === '\r' && text[i + 2] === '\n') i += 3;
        else {
          given = text[i + 1] ?? '';
          parts.push(given);
          quoted = true;
          i += 2;
        }
      } else if (c === "'") {
        given = single();
        parts.push(given);
        quoted = true;
      } else if (c === '"' && sticky(LINE_FEEDS) >= 0) {
        i = sticky(LINE_FEEDS);
        parts.push('\n');
        quoted = true;
      } else if (c === '"' || (c === '$' && text[i + 1] === '"')) {
        if (c === '$') i++;
        doubleQuoted(parts);
        given = text.slice(text.indexOf('"', at) + 1, i - 1).replace(/\\([$\x60"\\])|\\\r?\n/g, '$1');
        quoted = true;
      } else if (c === '$' && text[i + 1] === "'") {
        given = ansi();
        parts.push(given);
        quoted = true;
      } else if (c === '$' && !assigned && !state.blank && sticky(BLANK_VARIABLE) >= 0) {
        // $IFS is a blank: it ends the word.
        if (i === start) i = sticky(BLANK_VARIABLE);
        read = false;
      } else if (c === '$' || c === '\x60') expansion(parts, false);
      else if ((c === '<' || c === '>') && text[i + 1] === '(') {
        // <(...) is the path of a pipe.
        i += 2;
        within(() => commands(')'));
        parts.push('/dev/fd/0');
      } else if (c === '(') {
        if (assigned && text[i - 1] === '=') {
          within(list);
          break;
        }
        // PowerShell's @(...), and bash's extended globs.
        if (i === start || !'@?*+!'.includes(text[i - 1])) break;
        if (typeof parts.at(-1) === 'string') parts.push(parts.pop().slice(0, -1));
        i++;
        within(() => commands(')'));
        parts.push(SPLIT);
      } else if (' \t\r\n;&|<>)'.includes(c)) break;
      else if ('%!@{'.includes(c) && sticky(FOREIGN) >= 0) {
        i = sticky(FOREIGN);
        parts.push(SPLIT);
      } else if (c === '{' && sticky(BRACES) >= 0) {
        parts.push(SPLIT);
        const list = sticky(PLAIN_BRACES);
        listed ||= list < 0;
        i = Math.max(list, i + 1);
      } else if (c === '*' || c === '?') {
        parts.push(c === '?' ? ONE : WHOLE);
        i++;
      } else if (c === '[' && i < lastBracket && (i > start || !/^(?:\s|\[(?![:=.]))/.test(text.slice(i + 1, i + 3)))) {
        const end = sticky(BRACKET_GLOB);
        parts.push(end >= 0 ? ONE : SPLIT);
        i = end >= 0 ? end : i + 1;
      } else {
        if (c === '=' && !assigned && !quoted) assigned = ASSIGNED.test(text.slice(start, i));
        parts.push(c);
        i++;
      }
      const piece = given ?? text.slice(at, i);
      if (last) passed += /^\w/.test(piece) ? `\${${last}}` : `$${last}`;
      last = c === '"' || c === '$' ? LAST_VARIABLE.exec(text.slice(at, i))?.[1] ?? '' : '';
      if (!piece.endsWith(`$${last}`)) last = '';
      passed += last ? piece.slice(0, -last.length - 1) : piece;
    }
    if (last) passed += `$${last}`;
    if (i === start) return null;
    if (quoted && /[$\x60%!]/.test(passed)) state.strings.push([assigned ? passed.slice(passed.indexOf('=') + 1) : passed, depth]);
    i = Math.min(i, n);
    return { parts: merged(parts), quoted, assigned, listed, raw: text.slice(start, i), passed };
  };
  /** The words of an array assignment, x=(a b), which run nothing but their substitutions. */
  const list = () => {
    i++;
    for (blanks(true); i < n && text[i] !== ')'; blanks(true)) if (!readWord()) i++;
    i++;
  };
  /** A case pattern, up to the ) that ends it; none where the case ends (esac). */
  const pattern = () => {
    blanks(true);
    if (/^esac(?![\w.-])/.test(text.slice(i, i + 5))) return;
    if (text[i] === '(') i++;
    for (let inner = 0; i < n; ) {
      if (text[i] === '(') inner++;
      else if (text[i] === ')' && inner-- === 0) break;
      if (text[i] === '(' || text[i] === ')' || !readWord()) i++;
    }
    i++;
  };
  const blanks = (lines = false) => {
    for (; i < n; i++) {
      const c = text[i];
      if (c === '\\' && text[i + 1] === '\n') i++;
      else if (lines && c === '#') i = (text.indexOf('\n', i) + 1 || n + 1) - 1;
      else if (c !== ' ' && c !== '\t' && c !== '\r' && !(lines && c === '\n')) break;
    }
  };
  /** A redirection from its operator on: its target is no word of the command, and a here-document's text is taken later. */
  const redirect = (pipe) => {
    const here = /<<(?!<)(-?)/y;
    const at = sticky(here);
    if (at >= 0) {
      const tabs = text[at - 1] === '-';
      i = at;
      blanks();
      const word = readWord();
      if (word) heres.push({ end: textOf(word) ?? word.raw, quoted: word.quoted, tabs, pipe });
      return;
    }
    i = sticky(/<<<|&>>?|>>|>\||<>|[<>]&|[<>]/y);
    blanks();
    readWord();
  };
  /** The here-documents after the line feed at `i`. One whose end is not found is read on as commands. */
  const bodies = () => {
    i++;
    if (!heres.length) return;
    if (!lastLines) {
      // Where each line that may end one stands last, so a search is made only where it finds one.
      lastLines = new Map();
      for (let at = 0; at >= 0 && at < n;) {
        const next = text.indexOf('\n', at);
        const line = text.slice(at, next < 0 ? n : next).replace(/\r$/, '');
        lastLines.set(line, at);
        lastLines.set(line.replace(/^\t+/, ''), at);
        at = next < 0 ? -1 : next + 1;
      }
    }
    for (const here of heres) {
      if (!((lastLines.get(here.end) ?? -1) >= i)) continue;
      for (let at = i; at < n;) {
        const next = text.indexOf('\n', at);
        const line = text.slice(at, next < 0 ? n : next).replace(/\r$/, '');
        const after = next < 0 ? n : next + 1;
        if ((here.tabs ? line.replace(/^\t+/, '') : line) === here.end) {
          taken.push({ ...here, body: text.slice(i, at) });
          i = after;
          break;
        }
        at = after;
      }
    }
    heres = [];
  };
  /** Commands up to the unquoted `close` that ends them (a ) or the } of ${ cmd; }), or to the end of the text. */
  function commands(close = '') {
    // A here-document's text starts at a line feed of the command line that names it, not at one in a substitution there.
    const outer = [heres, here];
    [heres, here] = [[], false];
    read(close);
    [heres, here] = outer;
  }
  function read(close) {
    // The open groups, each with whether PowerShell runs what it yields (& (gcm git) push), and how many cases are open.
    const groups = [];
    let cases = 0;
    let pipe = [];
    // What stood before the command being read: a separator, or the bracket it is the first command in.
    let opener = close && '(';
    let words = [];
    // How many of them are keywords and assignments with nothing before them.
    let keywords = 0;
    // Whether a here-string or <(...) feeds the command, and whether a here-document does instead of a pipe.
    let fed = false;
    let own = false;
    const end = (next = '') => {
      // After a closed group only a keyword goes on with a command (PowerShell: Foo ($x) $y).
      if (words.length && (opener !== ')' || starter(words[0]))) {
        const before = state.held.length;
        evaluate(words, opener === ';' && groups.length ? '(' : opener, state);
        const held = state.held.length > before;
        pipe.push({ words, held });
        const takes = takesCommands(words, fed);
        state.fed ||= takes === true;
        state.reads ||= takes === 'stdin' && !own;
        fed = own = false;
        if (/^(?:echo|printf)$/i.test(toolOf(words[0]))) state.strings.push([words.slice(1).map((word) => word.passed).join(' '), depth]);
        const runs = stringRunners(words);
        if (runs.length || (held && words.some((word) => /^-[a-z]*c$/i.test(word.raw)))) {
          for (const word of words) if (word.quoted) nested(word.passed);
          // For cmd a ' is an ordinary character.
          if (runs.some((word) => /^(?:cmd|forfiles)$/i.test(toolOf(word)))) {
            for (const word of words) if (word.quoted && word.passed.includes("'")) nested(word.passed.replaceAll("'", ' '));
          }
        }
      }
      if (next !== '|') pipe = [];
      words = [];
      keywords = 0;
      opener = next;
    };
    const starter = (word) => word.assigned || STARTERS.has(word.raw);
    while (i < n) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\r') i++;
      else if (c === '\\' && text[i + 1] === '\n') i += 2;
      else if (c === '#') {
        const line = text.indexOf('\n', i);
        i = line < 0 ? n : line;
      } else if (c === '\n') {
        // A | goes on with the next line's command.
        if (words.length || opener !== '|') end('\n');
        bodies();
      } else if (c === ';') {
        end(';');
        i++;
        if (text[i] === ';' || text[i] === '&') {
          while (text[i] === ';' || text[i] === '&') i++;
          if (cases) pattern();
        }
      } else if (c === '&' && text[i + 1] !== '>') {
        const both = text[i + 1] === '&';
        end(both ? '&&' : '&');
        i += both ? 2 : 1;
      } else if (c === '|') {
        end('|');
        state.piped ||= text[i + 1] !== '|';
        i += text[i + 1] === '|' || text[i + 1] === '&' ? 2 : 1;
      } else if (c === '(') {
        if (words.length && text[i + 1] === ')') {
          // A function's name: its body follows.
          i += 2;
          words = [];
          keywords = 0;
          opener = '(';
          continue;
        }
        const callee = words.length ? words.length === 1 && words[0].raw === '.' : opener === '&';
        const sumAt = text[i + 1] === '(' && !words.length ? sumEnd(i) : -1;
        end('(');
        if (sumAt >= 0) {
          i += 2;
          sum(sumAt);
          continue;
        }
        // bash reads a (( that is no arithmetic twice, so which text its line's here-documents take is not sure.
        if (text[i + 1] === '(') heres = [];
        groups.push(callee);
        i++;
      } else if (c === ')') {
        end(')');
        i++;
        if (groups.length) {
          if (groups.pop()) {
            const members = sticky(MEMBERS);
            if (members >= 0) i = members;
            words = [{ parts: [SPLIT], quoted: false, assigned: false, raw: '()', passed: '' }];
            opener = '&';
          }
        } else if (close === ')') return;
        else opener = ';';
      } else if (c === '}') {
        end('}');
        i++;
        if (close === '}') return;
      } else if (c === '{' && sticky(FOREIGN) < 0 && sticky(BRACES) < 0 && sticky(/\{\w+\}[<>]/y) < 0) {
        end('{');
        i++;
      } else if (((c === '<' || c === '>') && text[i + 1] !== '(') || c === '&') {
        own ||= /^<<[^<]/.test(text.slice(i, i + 3)) && !/\d/.test(text[i - 1]);
        fed ||= sticky(/<<<|<[ \t]*<\(/y) >= 0;
        // After a group or a loop it feeds each command in there, as a pipe does.
        if ((own || fed) && (!words.length || /^(?:done|fi)$/.test(words[0].raw))) state.piped = true;
        redirect(pipe);
      } else {
        const word = readWord();
        // $IFS alone, or a character no word starts with.
        if (!word || (!word.parts.length && !word.quoted)) {
          if (!word) i++;
          continue;
        }
        // 2>file, {fd}>file
        if ((text[i] === '<' || text[i] === '>') && /^(?:\d+|\*|\{\w+\})$/.test(word.raw)) continue;
        const first = words.length === keywords;
        if (first && word.raw === 'case') {
          end();
          blanks();
          readWord();
          blanks(true);
          if (readWord()?.raw === 'in') {
            cases++;
            pattern();
          }
        } else if (first && word.raw === 'esac' && cases) {
          cases--;
          end();
        } else if (first && word.raw === '[[') {
          end();
          for (let item = null; i < n && item?.raw !== ']]'; ) {
            blanks(true);
            item = readWord();
            if (!item) i++;
          }
        } else if (first && (word.raw === 'function' || word.raw === 'for' || word.raw === 'select')) {
          // A name follows, and then a command or a word that starts one (for i do).
          end();
          blanks();
          readWord();
        } else {
          if (first && (starter(word) || word.raw === 'time' || word.raw === '-p')) keywords++;
          words.push(word);
        }
      }
    }
    end();
  }

  if (double) doubleQuoted([], false);
  else commands();
  for (const { body, quoted, pipe } of taken) {
    state.strings.push([body, depth]);
    // Its substitutions run as it is read, and its text where a shell, or a command held itself, reads it.
    if (!quoted) nested(body, true);
    if (pipe.some(({ words, held }) => held || shellAt(words) >= 0)) {
      nested(quoted ? body : body.replace(/\\([$\x60\\])/g, '$1'));
    }
  }
}

/** Whether `word` as a command's name may be one the rules know. `called`: PowerShell's & runs it (& $g.Source push). */
function mayName(word, called = false) {
  if (word.listed) return true;
  const base = lower(baseOf(word));
  // PowerShell's types ([string] $x) are no names.
  if (!base.some((part) => part > ONE) && !(base.includes(ONE) && base.some((part) => typeof part === 'string'))) return false;
  return (base.length === 1 && base[0] > ONE) || NAMES.some((name) => matches(base, name))
    || (called && base[0] > ONE && base.slice(1).every((part) => typeof part !== 'string' || /^(?:\.[a-z_]\w*)+$/.test(part)));
}
/** The name of the program that a word names, as written. */
const toolOf = (word) => (word.tool ??= /["'\\/.]/.test(word.raw) ? word.raw.replace(/["']/g, '').replace(/^.*[\\/]|\.exe$/gis, '') : word.raw);
/**
 * Where the program of the command `words` is named, from `at` on: past assignments, keywords, a word that may come to
 * nothing, and runners with their options and an option's value.
 */
function programAt(words, at = 0) {
  let runner = '';
  for (; at < words.length - 1; at++) {
    const { raw, assigned, parts } = words[at];
    const name = toolOf(words[at]).toLowerCase();
    if (RUNNERS.has(name)) runner = name;
    else if (/^-\D/.test(raw)) {
      if (runner && !RUNNERS.get(runner).test(raw)) at++;
    } else if (!assigned && !STARTERS.has(raw) && !/^\d/.test(raw) && !parts.every((part) => part === SPLIT)) break;
  }
  return Math.min(at, words.length - 1);
}
/** Whether the command `words` only reads what it names (grep sh). */
const isQuiet = (words, program) => QUIET.test(toolOf(words[program]));
/** The first shell that the command `words` names, or a word that reads commands as one does (eval), or -1. */
function shellAt(words) {
  const program = programAt(words);
  const quiet = isQuiet(words, program);
  return words.findIndex((word, at) => (at <= program ? SHELL.test(toolOf(word)) || SHELL_WORD.test(word.raw) : !quiet && SHELL.test(toolOf(word))));
}
/** The words of the command `words` that name a program that runs a command string (see SHELL). */
function stringRunners(words) {
  const program = programAt(words);
  const quiet = isQuiet(words, program);
  const shell = shellAt(words);
  const asked = words.some((word) => /^(?:-[a-z]*c|-S|--call|--split-string)/.test(word.raw));
  const exec = words.findIndex((word) => FIND_RUNS.has(word.raw));
  const executed = exec < 0 || exec === words.length - 1 ? -1 : programAt(words, exec + 1);
  return words.filter((word, at) => {
    if (at === shell) return true;
    const tool = toolOf(word);
    if (at <= program || (at > exec && at <= executed)) return STRING_RUNNER.test(tool) || (asked && STRING_OPTION.test(tool));
    // su runs its string wherever it stands, as a shell does (docker exec x su -c '...').
    return asked && !quiet && /^su$/.test(tool);
  });
}
/**
 * Whether a shell among `words` may be given any string of the line as its commands (echo '...' | bash, x='...'; eval
 * "$x"): true where a here-string (`fed`), <(...) or a word that cannot be read holds them, 'stdin' where it reads them from
 * its input, which a pipe anywhere in the line may feed. A plain command's output (eval "$(ssh-agent -s)") holds none of
 * the line's.
 */
function takesCommands(words, fed) {
  let takes = false;
  for (let at = shellAt(words); at >= 0 && at < words.length; at++) {
    // command -v names a shell and runs none.
    if ((!SHELL.test(toolOf(words[at])) && !SHELL_WORD.test(words[at].raw)) || /^-p?[vV]$/.test(words[at - 1]?.raw)) continue;
    let next = at + 1;
    while (/^[-+]/.test(words[next]?.raw)) next += SHELL_VALUES.test(words[next].raw) ? 2 : 1;
    const options = words.slice(at + 1, next);
    const given = words[next];
    if (options.some((word) => /^--(?:version|help)$/.test(word.raw))) continue;
    if (given && /^(?:<\(|\/dev\/)/.test(given.raw)) return true;
    if (!given || options.some((word) => /^-[a-z]*s/.test(word.raw))) takes = 'stdin';
    else if (given.parts.every((part) => typeof part !== 'string') && !/^"?\$\((?!\s*(?:cat|echo|printf)\b)[\w ./=-]+\)"?$/.test(given.raw)
      && (!SCRIPT_SHELL.test(toolOf(words[at])) || options.some((word) => COMMAND_OPTION.test(word.raw)))) return true;
    // A script's arguments name no shell.
    if (SCRIPT_SHELL.test(toolOf(words[at]))) break;
  }
  return takes === 'stdin' && fed ? true : takes;
}
/** Gives `state` the words after each held name of the command `words`, after the runners and options before it. */
function evaluate(words, opener, state) {
  // Words that are all read hold no name.
  if (words.every((word) => textOf(word) !== null)) return;
  // What a word is read as: a command's name, or a word after a runner, also right after its option that may take a value,
  // and before timeout's duration.
  const COMMAND = 0;
  const OPTIONS = 1;
  const VALUE = 2;
  const DURATION = 4;
  let switched = false;
  const seen = new Set();
  const todo = [];
  const visit = (at, mode, runner = '') => {
    const key = (at * RUNNER_NAMES.length + RUNNER_NAMES.indexOf(runner)) * 8 + mode;
    if (at < words.length && !seen.has(key)) {
      seen.add(key);
      todo.push([at, mode, runner]);
    }
  };
  visit(0, COMMAND);
  for (const [index, word] of words.entries()) {
    if (FIND_RUNS.has(word.raw)) visit(index + 1, COMMAND);
  }
  while (todo.length) {
    const [at, mode, runner] = todo.pop();
    const word = words[at];
    const text = textOf(word);
    if (word.assigned) {
      visit(at + 1, mode, runner);
      continue;
    }
    if (mode & OPTIONS) {
      const head = typeof word.parts[0] === 'string' ? word.parts[0] : '';
      if (/^-|^\/[a-z?]$/i.test(head)) {
        if (text === '-I' && runner === 'xargs') visit(at + 2, OPTIONS, runner);
        else visit(at + 1, text !== null && RUNNERS.get(runner).test(text) ? mode & ~VALUE : mode | VALUE, runner);
        continue;
      }
      if (mode & VALUE) {
        visit(at + 1, mode & ~VALUE, runner);
        visit(at, mode & ~VALUE, runner);
        continue;
      }
      if (mode & DURATION) {
        visit(at + 1, mode & ~DURATION, runner);
        continue;
      }
    }
    // A variable that comes to nothing leaves the next word as the name.
    if (word.parts.every((part) => part === SPLIT)) visit(at + 1, COMMAND);
    if (mayName(word, opener === '&' && at === 0)) {
      const next = words[at + 1];
      if (next?.raw === '-=' || ((opener === '(' || opener === '{') && next && OPERATOR.test(next.raw))) continue;
      state.held.push([word, words.slice(at + 1, at + 1 + WORDS)]);
      continue;
    }
    // A name with a part that may hold a blank may end there ($g$x'push').
    // At most 8 parts of the name before it are read: no name is longer.
    const ends = (cut) => mayName({ parts: cut < 8 ? word.parts.slice(0, cut + 1) : [WHOLE, ...word.parts.slice(cut - 7, cut + 1)] });
    for (const start of startsIn(word, words.slice(at + 1, at + WORDS), ends)) state.held.push([null, start]);
    const base = baseOf(word);
    const name = base.every((part) => typeof part === 'string') ? base.join('').toLowerCase().replace(/\.exe$/, '') : '';
    if (STARTERS.has(word.raw)) visit(at + 1, COMMAND);
    else if (RUNNERS.has(name)) {
      // command -v names a command and runs none.
      if (name === 'command' && /^-p?[vV]$/.test(words[at + 1]?.raw ?? '')) continue;
      visit(at + 1, name === 'timeout' ? OPTIONS | DURATION : OPTIONS, name);
      // cmd's start takes a quoted title first.
      if (name === 'start' && words[at + 1]?.quoted) visit(at + 2, OPTIONS, name);
    } else if (SCRIPT_SHELL.test(name)) {
      const option = words.findIndex((item, index) => index > at && COMMAND_OPTION.test(item.raw));
      if (option >= 0) visit(option + 1, OPTIONS, 'eval');
    } else if (name === 'cmd' && !switched) {
      switched = true;
      for (let index = at + 1; index < words.length; index++) {
        const [head, ...parts] = words[index].parts;
        if (!/\/[ck]$/i.test(head)) continue;
        // Also glued to the name (cmd /c%g% push).
        if (!parts.length) visit(index + 1, COMMAND);
        else if (mayName({ parts })) state.held.push([{ ...words[index], raw: `\0${words[index].raw}`, parts }, words.slice(index + 1, index + 1 + WORDS)]);
      }
    }
  }
}

/**
 * The held commands of `text`, each as [its name (null where it ends inside a word), [the words after it]], or null where the
 * substitutions are nested past what is read.
 */
export function heldCommands(text) {
  if (!HOLDS.test(text)) return [];
  // `strings`: the quoted words and the words of each echo or printf, each with its depth, read as commands where `fed`
  // finds a shell that may be given them, or `reads` one that reads its input and `piped` a pipe. `blank`: whether $IFS may
  // be empty. `scanned`: the texts inside the line read so far, each read once.
  const state = { held: [], deep: false, fed: false, piped: false, reads: false, blank: IFS_NAMED.test(text), strings: [], scanned: new Set() };
  scan(text, 0, state);
  const seen = new Set();
  for (let index = 0; (state.fed || (state.piped && state.reads)) && !state.deep && index < state.strings.length; index++) {
    const [string, depth] = state.strings[index];
    if (seen.has(string)) continue;
    seen.add(string);
    if (depth >= DEPTH) state.deep = true;
    else scan(string, depth + 1, state);
  }
  if (state.deep) return null;
  // The same short command, read once.
  const given = new Set();
  return state.held.filter(([name, words]) => {
    if (!name || words.length > 8) return true;
    const key = [name, ...words].map((word) => word.raw).join('\0');
    return !given.has(key) && given.add(key);
  });
}

/**
 * `command` (see heldCommands) as lines of `tool`: { name, values: its options that take a value, denied: the words that
 * the rules deny after its options ('') and after one of them that needs a second word }. Each line is the name, the
 * subcommand and its second word where one decides, without the options before them, save one that may set a Git alias. A
 * word that cannot be read is given as the denied word it may be, others as they are. A part that may hold a blank may
 * start the subcommand in the middle of a word ($g$x'push'), so from each such part on the words are a line of their own.
 */
export function heldWords([first, words], { name, values, denied }) {
  const lines = [];
  const starts = [words];
  if (first) starts.push(...startsIn(first, words));
  for (let start = 0; start < starts.length; start++) {
    const line = [name];
    // The subcommand, and the option whose value comes next.
    let key = '';
    let option = '';
    for (const [index, word] of starts[start].entries()) {
      const text = textOf(word);
      const head = typeof word.parts[0] === 'string' ? word.parts[0].toLowerCase() : '';
      const may = (candidates) => candidates.find((candidate) => matches(firstWord(word), candidate.toLowerCase()));
      const alias = text === null ? (head.length < 6 ? 'alias.'.startsWith(head) : head.startsWith('alias.')) : /^alias\./i.test(text);
      const plain = (text ?? `${head}_`).replaceAll('^', '').replace(/[^\w.:/=@+-]/g, '_') || '_';
      if (start === 0) starts.push(...startsIn(word, words.slice(index + 1)));
      if (option) {
        // Git's -c may set an alias, which a word after it then names.
        if (alias && /^-c$|config/.test(option) && index + 1 < starts[start].length) line.push('-c', 'alias.x');
        option = '';
      } else if (head.startsWith('-') || index === WORDS - 1) {
        // An option that may come to one that takes a value hides which word is the subcommand, and so do too many.
        if ((text === null && !head.includes('=') && may(values)) || index === WORDS - 1) line.push(denied[''][0]);
        if (values.includes(text)) option = text;
        // The second word comes right after the first, or after gh's -R.
        else if (key && key !== 'config' && !(name === 'gh' && /^(?:-r|--repo)/.test(head))) break;
      } else if (!key) {
        key = (text === null && (may(denied['']) ?? may(Object.keys(denied).filter(Boolean)))) || plain.toLowerCase();
        line.push(key);
        if (!denied[key]) break;
        // Its second word may start inside it (pr$x'create').
        const second = startsIn(word, []).next().value;
        const verb = text === null && second && denied[key].find((candidate) => matches(firstWord(second[0]), candidate.toLowerCase()));
        if (verb) lines.push(`${name} ${key} ${verb}`);
      } else {
        line.push((text === null && (key === 'config' ? alias && 'alias.x' : may(denied[key]))) || plain);
        if (key !== 'config') break;
      }
    }
    if (line.length > 1) lines.push(line.join(' '));
  }
  return lines;
}
