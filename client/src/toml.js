// 够用的 TOML 子集解析：表头、点分键、字符串、数组、行内表，以及布尔值；数字按原样返回字符串。
// 只用来读取 Codex 的 config.toml。遇到解析不了的写法会抛错，由调用方退回只取名称。

// 去掉不在字符串里的注释
function stripComment(line) {
  let quote = '';
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '#') return line.slice(0, index);
  }
  return line;
}

// 引号、方括号和花括号都成对出现才算一条完整的语句，数组可以跨行
function complete(statement) {
  let depth = 0;
  let quote = '';
  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '[' || char === '{') depth += 1;
    else if (char === ']' || char === '}') depth -= 1;
  }
  return !quote && depth <= 0;
}

// 按不在引号里的点拆开键名，去掉键名上的引号
function splitKey(source) {
  const keys = [];
  let current = '';
  let quote = '';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === '\\' && quote === '"') current += source[index += 1];
      else if (char === quote) quote = '';
      else current += char;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '.') {
      keys.push(current.trim());
      current = '';
    } else current += char;
  }
  keys.push(current.trim());
  return keys;
}

function parseValue(source) {
  let index = 0;
  const skipSpace = () => { while (index < source.length && /\s/.test(source[index])) index += 1; };
  const parseString = () => {
    const quote = source[index];
    const triple = quote.repeat(3);
    if (source.slice(index, index + 3) === triple) {
      const end = source.indexOf(triple, index + 3);
      if (end < 0) throw new Error('多行字符串没有结束');
      const value = source.slice(index + 3, end);
      index = end + 3;
      return value;
    }
    let value = '';
    for (index += 1; index < source.length; index += 1) {
      const char = source[index];
      if (quote === '"' && char === '\\') {
        const escape = source[index += 1];
        if (escape === 'u' || escape === 'U') {
          const width = escape === 'u' ? 4 : 8;
          const code = Number.parseInt(source.slice(index + 1, index + 1 + width), 16);
          if (!Number.isFinite(code)) throw new Error('转义字符不完整');
          value += String.fromCodePoint(code);
          index += width;
        } else value += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' })[escape] ?? escape;
      } else if (char === quote) {
        index += 1;
        return value;
      } else value += char;
    }
    throw new Error('字符串没有结束');
  };
  const parseValue = () => {
    skipSpace();
    const char = source[index];
    if (char === '"' || char === "'") return parseString();
    if (char === '[') {
      index += 1;
      const items = [];
      for (;;) {
        skipSpace();
        if (source[index] === ']') {
          index += 1;
          return items;
        }
        items.push(parseValue());
        skipSpace();
        if (source[index] === ',') index += 1;
        else if (source[index] !== ']') throw new Error('数组格式不对');
      }
    }
    if (char === '{') {
      index += 1;
      const table = Object.create(null);
      for (;;) {
        skipSpace();
        if (source[index] === '}') {
          index += 1;
          return table;
        }
        const start = index;
        while (index < source.length && /[^\s=,{}[\]]/.test(source[index])) index += 1;
        const key = splitKey(source.slice(start, index).trim());
        skipSpace();
        if (source[index] !== '=' || key.length !== 1) throw new Error('行内表格式不对');
        index += 1;
        table[key[0]] = parseValue();
        skipSpace();
        if (source[index] === ',') index += 1;
        else if (source[index] !== '}') throw new Error('行内表格式不对');
      }
    }
    const start = index;
    while (index < source.length && /[^\s,}\]]/.test(source[index])) index += 1;
    if (start === index) throw new Error('缺少值');
    const bare = source.slice(start, index);
    return bare === 'true' ? true : bare === 'false' ? false : bare;
  };
  const value = parseValue();
  skipSpace();
  if (index !== source.length) throw new Error('值后面有多余内容');
  return value;
}

// 沿键名逐层进入或创建子表
function descend(node, keys, create) {
  let current = node;
  for (const key of keys) {
    if (create && current[key] === undefined) current[key] = Object.create(null);
    if (!current[key] || typeof current[key] !== 'object') throw new Error('键名冲突');
    current = current[key];
  }
  return current;
}

function assign(table, statement) {
  const equals = statement.indexOf('=');
  if (equals < 0) throw new Error('不是键值对');
  const keys = splitKey(statement.slice(0, equals));
  const target = descend(table, keys.slice(0, -1), true);
  target[keys[keys.length - 1]] = parseValue(statement.slice(equals + 1));
}

export function parseToml(text) {
  const root = Object.create(null);
  let table = root;
  let statement = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    const header = !statement && /^\[[^\]]*\]$/.test(line) ? line.slice(1, -1).trim() : '';
    if (header) {
      if (header.startsWith('[')) throw new Error('不支持数组表');
      table = descend(root, splitKey(header), true);
      continue;
    }
    if (!line) continue;
    statement = statement ? `${statement} ${line}` : line;
    if (complete(statement)) {
      assign(table, statement);
      statement = '';
    }
  }
  if (statement) throw new Error('最后一行不完整');
  return root;
}
