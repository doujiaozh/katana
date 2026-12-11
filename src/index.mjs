// katana 公开 API：长得像 RegExp，代价不像 RegExp。
//
//   import { compile } from 'katana-regex';
//   const re = compile('(a+)+$');     // 这条正则在 V8 里能把 CPU 烧穿
//   re.test('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!'); // katana：几毫秒，永远几毫秒

import { Parser } from './parser.mjs';
import { compile as compileProgram, disasm as disasmProgram } from './compiler.mjs';
import { VM } from './vm.mjs';

export { RegexSyntaxError } from './parser.mjs';

const STATS = Symbol('katana.stats');

/**
 * @param {string} pattern
 * @param {string} [flags] 支持 i m s（g/y 由 matchAll 负责，d 被忽略）
 */
export function compile(pattern, flags = '') {
  return new Katana(pattern, flags);
}

export class Katana {
  /**
   * @param {string} pattern
   * @param {string} [flagStr]
   */
  constructor(pattern, flagStr = '') {
    if (typeof pattern !== 'string') {
      throw new TypeError('katana 只接受字符串模式（不是 RegExp 对象）');
    }
    const { ast, groupCount, flags, names } = Parser.parse(pattern, flagStr);
    const compiled = compileProgram(ast);
    this.ast = ast;
    this.source = pattern;
    this.flags = flagStr;
    this.groupCount = groupCount;
    this.names = names;
    this.program = compiled;
    this.vm = new VM(compiled, {
      multiline: flags.m,
      groupCount,
      onlyStartAtZero: startsWithCaret(ast, flags.m),
    });
  }

  /** @param {string} input */
  test(input) {
    return this.vm.test(input) ;
  }

  /**
   * @param {string} input
   * @param {number} [from]
   */
  exec(input, from = 0) {
    const r = this.vm.exec(input, from);
    if (r === null) return null;
    const slots = r.slots;
    const out = new Array(this.groupCount + 1);
    for (let i = 0; i <= this.groupCount; i++) {
      const s = slots[i * 2];
      const e = slots[i * 2 + 1];
      out[i] = s < 0 || e < 0 ? undefined : input.slice(s, e);
    }
    out.index = slots[0];
    out.input = input;
    out.groups = undefined;
    if (this.names.size > 0) {
      /** @type {Record<string, string|undefined>} */
      const g = {};
      for (const [name, idx] of this.names) g[name] = out[idx];
      out.groups = g;
    }
    Object.defineProperty(out, STATS, {
      value: { steps: this.vm.steps, threads: this.vm.threadsAdded },
      enumerable: false,
    });
    return out;
  }

  /** 返回所有（不重叠）匹配，含空匹配推进保护 */
  findAll(input) {
    const out = [];
    let pos = 0;
    while (pos <= input.length) {
      const m = this.exec(input, pos);
      if (m === null) break;
      out.push(m);
      pos = m.index + Math.max(1, m[0].length);
    }
    return out;
  }

  /** 与 String.prototype.matchAll 对齐的迭代器 */
  *matchAll(input) {
    let pos = 0;
    while (pos <= input.length) {
      const m = this.exec(input, pos);
      if (m === null) break;
      yield m;
      pos = m.index + Math.max(1, m[0].length);
    }
  }

  /** 匹配统计：步数 = 输入长度量级，线程数 = 程序状态量级 */
  get stats() {
    return { steps: this.vm.steps, threads: this.vm.threadsAdded };
  }

  /** 反汇编成 NFA 程序，用于 `katana why` */
  disasm() {
    return disasmProgram(this.program);
  }

  toString() {
    return `/${this.source}/${this.flags}`;
  }
}

/**
 * 模式是否被 `^` 钉死在开头：所有能消费字符的路径都必须先过 start 断言。
 * @param {any} ast
 * @param {boolean} multiline
 */
function startsWithCaret(ast, multiline) {
  if (multiline) return false;
  let node = ast;
  for (;;) {
    switch (node.type) {
      case 'assert':
        return node.kind === 'start';
      case 'concat':
        if (node.items.length === 0) return false;
        node = node.items[0];
        continue;
      case 'group':
        node = node.node;
        continue;
      case 'alt':
        return node.branches.every((b) => startsWithCaret(b, multiline));
      case 'repeat':
        if (node.min < 1) return false;
        node = node.node;
        continue;
      default:
        return false;
    }
  }
}
