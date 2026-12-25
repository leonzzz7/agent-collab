// Presentation-only conversion for text messages. Preserve the protocol tail
// byte for byte: legacy peers decode that payload directly from the message.
export function plainText(body) {
  if (typeof body !== 'string') return body;
  const marker=body.lastIndexOf('\n[agent-collab:v1]');
  if(marker>=0)return plainText(body.slice(0,marker))+body.slice(marker);
  const lines = body.split('\n');
  const result = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        result.push('代码结束');
        fence = null;
      } else result.push(line);
      continue;
    }
    const open = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/);
    if (open && lines.slice(i + 1).some(candidate => {
      const close = candidate.match(/^\s*(`{3,}|~{3,})\s*$/);
      return close && close[1][0] === open[1][0] && close[1].length >= open[1].length;
    })) {
      fence = open[1];
      result.push(open[2] ? `代码（${open[2]}）` : '代码');
      continue;
    }
    if (open) { result.push(...lines.slice(i)); break; }
    if (i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = tableCells(line);
      if (header && header.length === tableCells(lines[i + 1]).length) {
        i += 2;
        let rows = 0;
        while (i < lines.length) {
          const cells = tableCells(lines[i]);
          if (!cells || cells.length !== header.length) break;
          result.push('- ' + cells.map((cell, n) => `${inline(header[n])}：${inline(cell)}`).join('；'));
          rows++;
          i++;
        }
        if (!rows) result.push(header.map(inline).join(' | '));
        i--;
        continue;
      }
    }
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (heading) {
      result.push(`【${inline(heading[1])}】`);
      continue;
    }
    result.push(inline(line.replace(/^(\s*)[+*]\s+/, '$1- ').replace(/^\s*>\s?/, '│ ')));
  }
  return result.join('\n');
}

function tableCells(line) {
  if (!line.includes('|')) return null;
  const cells = [];
  let cell = '', escaped = false, code = 0;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (escaped) { cell += char; escaped = false; continue; }
    if (char === '\\') { cell += char; escaped = true; continue; }
    if (char === '`') {
      let end = i + 1;
      while (line[end] === '`') end++;
      const count = end - i;
      if (!code) code = count;
      else if (code === count) code = 0;
      cell += line.slice(i, end); i = end - 1; continue;
    }
    if (char === '|' && !code) { cells.push(cell.trim()); cell = ''; }
    else cell += char;
  }
  cells.push(cell.trim());
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells.length > 1 ? cells.map(value => value.replace(/\\\|/g, '|')) : null;
}

function isTableSeparator(line) {
  const cells = tableCells(line);
  return cells && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}

function inline(line) {
  // Hide inline code and native Feishu mentions while formatting surrounding
  // text. Literal code content and the native mention tags remain unchanged.
  const protectedParts = [];
  let marker = '\uE000';
  while (line.includes(marker)) marker += '\uE000';
  const keep = value => `${marker}${protectedParts.push(value) - 1}${marker}`;
  let text = line.replace(/<at\b[^>]*>[\s\S]*?<\/at>|(`+)(.+?)\1/gi,
    (match, ticks, code) => keep(ticks ? code : match));
  text = replaceLinks(text);
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s.,!?，。！？、)])/g, '$1$2')
    .replace(/~~([^~\n]+)~~/g, '$1');
  for (let i = 0; i < protectedParts.length; i++) text = text.replace(`${marker}${i}${marker}`, () => protectedParts[i]);
  return text;
}

function replaceLinks(text) {
  // Balance URL parentheses so common documentation URLs do not get cut off.
  const opening = /!?\[([^\]\n]+)\]\(/g;
  let output = '', last = 0, match;
  while ((match = opening.exec(text))) {
    let depth = 0, end = -1, escaped = false;
    for (let i = opening.lastIndex; i < text.length; i++) {
      const char = text[i];
      if (escaped) { escaped = false; continue; }
      if (char === '\\') { escaped = true; continue; }
      if (char === '(') depth++;
      if (char === ')') {
        if (!depth) { end = i; break; }
        depth--;
      }
    }
    if (end < 0) continue;
    const url = text.slice(opening.lastIndex, end);
    if (!/^(?:https?:\/\/|mailto:)/i.test(url)) continue;
    output += text.slice(last, match.index)
      + `${match[0].startsWith('!') ? '图片：' : ''}${match[1]}（${url}）`;
    last = end + 1;
    opening.lastIndex = last;
  }
  return output + text.slice(last);
}
