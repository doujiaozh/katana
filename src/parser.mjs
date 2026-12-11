// 正则源码 → AST。手写递归下降，零依赖。
// 设计原则：凡是会把时间复杂度拖进指数深渊的语法（反向引用 / 环视），
// 在编译期就直接拒绝——宁可报错，也不给你一颗定时炸弹。

import { CharSet, DIGIT, WORD, SPACE, DOT } from './charset.mjs';

export class RegexSyntaxError extends Error {
  constructor(message, pattern, pos) {
    super(`${message}（位置 ${pos}，模式 ${JSON.stringify(pattern)}）`);
    this.name = 'RegexSyntaxError';
    this.pattern = pattern;
    this.pos = pos;
  }
}

const MAX_REPEAT = 10000;

/**
 * @typedef {object} Flags
 * @property {boolean} i
 * @property {boolean} m
 * @property {boolean} s
 */

export class Parser {
  /**
   * @param {string} pattern
   * @param {Flags} flags
   */
  constructor(pattern, flags) {
    this.src = pattern;
    this.pos = 0;
    this.flags = flags;
    this.groupCount = 0;
    /** @type {Map<string, number>} */
    this.names = new Map();
  }

  /**
   * @param {string} pattern
   * @param {string} flagStr
   */
  static parse(pattern, flagStr = '') {
    /** @type {Flags} */
    const flags = { i: false, m: false, s: false };
    for (const ch of flagStr) {
      if (ch === 'i' || ch === 'm' || ch === 's') {
        if (flags[ch]) throw new SyntaxError(`重复的修饰符 "${ch}"`);
        flags[ch] = true;
      } else if (ch === 'g' || ch === 'y' || ch === 'd') {
        // 全局 / 粘连语义由调用方调度，与单次匹配的引擎核心无关
        continue;
      } else if (ch === 'u' || ch === 'v') {
        throw new SyntaxError(
          'katana 以 UTF-16 code unit 为单位匹配，不支持 "u"/"v" 修饰符',
        );
      } else {
        throw new SyntaxError(`不支持的修饰符 "${ch}"`);
      }
    }
    const p = new Parser(pattern, flags);
    const ast = p.parseAlternation();
    if (p.pos !== p.src.length) {
      throw new RegexSyntaxError('多余的 ")"', p.src, p.pos);
    }
    return { ast, groupCount: p.groupCount, flags, names: p.names };
  }

  peek() {
    return this.pos < this.src.length ? this.src[this.pos] : '';
  }

  eat(ch) {
    if (this.src.startsWith(ch, this.pos)) {
      this.pos += ch.length;
      return true;
    }
    return false;
  }

  parseAlternation() {
    /** @type {any[]} */
    const branches = [this.parseConcat()];
    while (this.eat('|')) branches.push(this.parseConcat());
    if (branches.length === 1) return branches[0];
    return { type: 'alt', branches };
  }

  parseConcat() {
    /** @type {any[]} */
    const items = [];
    for (;;) {
      const ch = this.peek();
      if (ch === '' || ch === '|' || ch === ')') break;
      items.push(this.parseRepeat());
    }
    if (items.length === 0) return { type: 'empty' };
    if (items.length === 1) return items[0];
    return { type: 'concat', items };
  }

  parseRepeat() {
    let node = this.parseAtom();
    for (;;) {
      const ch = this.peek();
      /** @type {{min:number,max:number}|null} */
      let q = null;
      if (ch === '*') {
        this.pos += 1;
        q = { min: 0, max: Infinity };
      } else if (ch === '+') {
        this.pos += 1;
        q = { min: 1, max: Infinity };
      } else if (ch === '?') {
        this.pos += 1;
        q = { min: 0, max: 1 };
      } else if (ch === '{') {
        q = this.tryParseBraceQuantifier();
        if (!q) break;
      } else {
        break;
      }
      let greedy = true;
      if (this.peek() === '?') {
        this.pos += 1;
        greedy = false;
      }
      node = { type: 'repeat', node, min: q.min, max: q.max, greedy };
    }
    return node;
  }

  /** 解析 {n} {n,} {n,m}；不是量词就回退，让 '{' 当字面量 */
  tryParseBraceQuantifier() {
    const start = this.pos;
    const m = /^\{(\d+)(,(\d*))?\}/.exec(this.src.slice(this.pos));
    if (!m) return null;
    this.pos += m[0].length;
    const min = Number(m[1]);
    /** @type {number} */
    let max;
    if (m[2] === undefined) max = min;
    else if (m[3] === '') max = Infinity;
    else max = Number(m[3]);
    if (!Number.isFinite(min) || min > MAX_REPEAT) {
      throw new RegexSyntaxError(`重复次数超过 ${MAX_REPEAT}`, this.src, start);
    }
    if (max !== Infinity && (max > MAX_REPEAT || max < min)) {
      throw new RegexSyntaxError('重复次数区间非法', this.src, start);
    }
    return { min, max };
  }

  parseAtom() {
    const ch = this.peek();
    if (ch === '') throw new RegexSyntaxError('模式意外结束', this.src, this.pos);

    if (ch === '(') return this.parseGroup();
    if (ch === '[') return this.parseClass();
    if (ch === '.') {
      this.pos += 1;
      return this.literalSet(this.flags.s ? DOT_ALL() : DOT());
    }
    if (ch === '^') {
      this.pos += 1;
      return { type: 'assert', kind: 'start' };
    }
    if (ch === '$') {
      this.pos += 1;
      return { type: 'assert', kind: 'end' };
    }
    if (ch === '\\') return this.parseEscape();
    if (ch === '*' || ch === '+' || ch === '?') {
      throw new RegexSyntaxError(`没有东西可以被 "${ch}" 修饰`, this.src, this.pos);
    }
    if (ch === ')') throw new RegexSyntaxError('多余的 ")"', this.src, this.pos);

    this.pos += 1;
    return this.literalChar(ch.charCodeAt(0));
  }

  parseGroup() {
    const open = this.pos;
    this.pos += 1; // '('
    if (this.eat('?:')) {
      const node = this.parseAlternation();
      if (!this.eat(')')) throw new RegexSyntaxError('缺少 ")"', this.src, open);
      return node;
    }
    if (this.src.startsWith('?=', this.pos) || this.src.startsWith('?!', this.pos)) {
      throw unsupported('环视断言（lookahead）', this.src, open);
    }
    if (this.src.startsWith('?<=', this.pos) || this.src.startsWith('?<!', this.pos)) {
      throw unsupported('环视断言（lookbehind）', this.src, open);
    }
    let name = null;
    if (this.src.startsWith('?<', this.pos)) {
      const close = this.src.indexOf('>', this.pos);
      if (close < 0) throw new RegexSyntaxError('命名分组缺少 ">"', this.src, open);
      name = this.src.slice(this.pos + 2, close);
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) {
        throw new RegexSyntaxError('非法分组名', this.src, open);
      }
      if (this.names.has(name)) {
        throw new RegexSyntaxError(`重复的分组名 "${name}"`, this.src, open);
      }
      this.pos = close + 1;
    }
    this.groupCount += 1;
    const index = this.groupCount;
    if (name) this.names.set(name, index);
    const node = this.parseAlternation();
    if (!this.eat(')')) throw new RegexSyntaxError('缺少 ")"', this.src, open);
    return { type: 'group', index, node };
  }

  parseClass() {
    const open = this.pos;
    this.pos += 1; // '['
    let neg = false;
    if (this.peek() === '^') {
      this.pos += 1;
      neg = true;
    }
    /** @type {[number, number][]} */
    const ranges = [];
    let first = true;
    for (;;) {
      const ch = this.peek();
      if (ch === '') throw new RegexSyntaxError('字符类未闭合', this.src, open);
      if (ch === ']' && !first) {
        this.pos += 1;
        break;
      }
      first = false;
      const unit = this.classUnit();
      const next = this.peek();
      if (unit.single !== null && next === '-' && this.src[this.pos + 1] !== ']' && this.src[this.pos + 1] !== undefined) {
        this.pos += 1; // '-'
        const hi = this.classUnit();
        if (hi.single === null) {
          throw new RegexSyntaxError('字符类区间的右端必须是单个字符', this.src, this.pos);
        }
        if (hi.single < unit.single) {
          throw new RegexSyntaxError('字符类区间非法', this.src, this.pos);
        }
        pushFolded(ranges, unit.single, hi.single, this.flags.i);
      } else {
        for (const [lo, hi] of unit.ranges) pushFolded(ranges, lo, hi, this.flags.i);
      }
    }
    return { type: 'char', set: new CharSet(ranges, neg) };
  }

  /**
   * 字符类里的一个「单元」：单字符、转义或预定义类
   * @returns {{single: number|null, ranges: [number,number][]}}
   */
  classUnit() {
    const ch = this.peek();
    if (ch === '\\') {
      const save = this.pos;
      this.pos += 1;
      const e = this.peek();
      const single = this.singleEscapeCode(e);
      if (single !== null) {
        this.pos += 1;
        return { single, ranges: [[single, single]] };
      }
      const set = this.predefClass(e);
      if (set) {
        this.pos += 1;
        return { single: null, ranges: set.ranges.slice() };
      }
      throw new RegexSyntaxError(`无法识别的转义 "\\${e}"`, this.src, save);
    }
    this.pos += 1;
    const code = ch.charCodeAt(0);
    return { single: code, ranges: [[code, code]] };
  }

  /** 单个字符的转义 → code unit，或 null（表示这不是单字符） */
  singleEscapeCode(e) {
    switch (e) {
      case 'n': return 0x0a;
      case 'r': return 0x0d;
      case 't': return 0x09;
      case 'f': return 0x0c;
      case 'v': return 0x0b;
      case '0': return 0x00;
      case 'b': return 0x08; // 仅在字符类内部；外面是断言
      default: break;
    }
    if (e === 'x') {
      const hex = this.src.slice(this.pos + 1, this.pos + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        this.pos += 2;
        return parseInt(hex, 16);
      }
      throw new RegexSyntaxError('\\x 后需要两位十六进制', this.src, this.pos);
    }
    if (e === 'u') {
      const hex = this.src.slice(this.pos + 1, this.pos + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        this.pos += 4;
        return parseInt(hex, 16);
      }
      throw new RegexSyntaxError('\\u 后需要四位十六进制', this.src, this.pos);
    }
    if (/[1-9]/.test(e)) {
      throw unsupported('反向引用（backreference）', this.src, this.pos);
    }
    if (/[a-zA-Z]/.test(e)) return null; // 交给预定义类判断
    return e.charCodeAt(0); // 转义量词 / 转义标点
  }

  /** \d \w \s \D \W \S → CharSet，其他返回 null */
  predefClass(e) {
    switch (e) {
      case 'd': return DIGIT();
      case 'w': return WORD();
      case 's': return SPACE();
      case 'D': return DIGIT().complement();
      case 'W': return WORD().complement();
      case 'S': return SPACE().complement();
      default: return null;
    }
  }

  parseEscape() {
    const at = this.pos;
    this.pos += 1;
    const e = this.peek();
    if (e === '') throw new RegexSyntaxError('模式以 "\\" 结束', this.src, at);
    if (e === 'b') {
      this.pos += 1;
      return { type: 'assert', kind: 'wordBoundary' };
    }
    if (e === 'B') {
      this.pos += 1;
      return { type: 'assert', kind: 'notWordBoundary' };
    }
    const set = this.predefClass(e);
    if (set) {
      this.pos += 1;
      return this.literalSet(set);
    }
    const single = this.singleEscapeCode(e);
    if (single !== null) {
      this.pos += 1;
      return this.literalChar(single);
    }
    throw new RegexSyntaxError(`无法识别的转义 "\\${e}"`, this.src, at);
  }

  literalChar(code) {
    const ranges = [];
    pushFolded(ranges, code, code, this.flags.i);
    return { type: 'char', set: new CharSet(ranges, false) };
  }

  literalSet(set) {
    if (!this.flags.i || set.neg) return { type: 'char', set };
    const ranges = [];
    for (const [lo, hi] of set.ranges) pushFolded(ranges, lo, hi, true);
    return { type: 'char', set: new CharSet(ranges, false) };
  }
}

function DOT_ALL() {
  return new CharSet([[0x00, 0xffff]]);
}

function unsupported(what, pattern, pos) {
  return new RegexSyntaxError(
    `${what}会把匹配拖回指数级回溯，katana 在编译期直接拒绝。请改写等价正则或分两步处理`,
    pattern,
    pos,
  );
}

/** ASCII 大小写折叠（完整 Unicode 折叠不在 MVP 范围内，README 里写清楚） */
function pushFolded(ranges, lo, hi, fold) {
  ranges.push([lo, hi]);
  if (!fold) return;
  const l0 = Math.max(lo, 0x41);
  const h0 = Math.min(hi, 0x5a);
  if (l0 <= h0) ranges.push([l0 + 0x20, h0 + 0x20]);
  const l1 = Math.max(lo, 0x61);
  const h1 = Math.min(hi, 0x7a);
  if (l1 <= h1) ranges.push([l1 - 0x20, h1 - 0x20]);
}
