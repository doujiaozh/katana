// Pike VM：一次线性扫描，所有 NFA 状态并行推进。
// 没有递归、没有回溯、没有「这个正则会不会炸」的祈祷。
//
// 关键不变量：
//   1. 每个线程列表按优先级有序（split 的左支先入列），因此 leftmost-first
//      语义与 PCRE/JS 一致 —— 不是「另一种正则」，而是同一个答案、不同的代价。
//   2. 同一 pc 在同一位置只保留最高优先级的线程（去重），这才是线性的根源。
//   3. 遇到 MATCH 线程时，列表里它之后（优先级更低）的线程全部丢弃。

import { isWordCode } from './charset.mjs';

class ThreadList {
  /** @param {number} size 程序长度 */
  constructor(size) {
    this.pcs = new Int32Array(size);
    this.caps = /** @type {Int32Array[]} */ (new Array(size));
    this.n = 0;
    this.seenPc = new Int32Array(size).fill(-1);
    this.gen = 0;
  }

  reset() {
    this.n = 0;
    this.gen += 1;
  }
}

export class VM {
  /**
   * @param {{prog:any[], firstSets:any[], emptyOk:boolean}} compiled
   * @param {{multiline?:boolean, groupCount?:number, onlyStartAtZero?:boolean, unicode?:boolean}} opts
   */
  constructor(compiled, opts = {}) {
    this.prog = compiled.prog;
    this.multiline = !!opts.multiline;
    this.groupCount = opts.groupCount ?? 0;
    this.onlyStartAtZero = !!opts.onlyStartAtZero;
    this.slotCount = (this.groupCount + 1) * 2;
    this.emptyCaps = new Int32Array(this.slotCount).fill(-1);
    this.clist = new ThreadList(this.prog.length);
    this.nlist = new ThreadList(this.prog.length);
    /** @type {any[]} */
    this.stack = [];
    this.prefilter = buildPrefilter(compiled);
    this.scan = buildScan(compiled);
    this.steps = 0;
    this.threadsAdded = 0;
  }

  /**
   * 在「当前没有任何活跃线程」时，用原生 indexOf / 单字符类扫描直接跳到下一个
   * 可能的起始位置。注意：这里只做「哪个位置值得试」的粗筛，绝不承担匹配语义，
   * 所以哪怕 V8 自己在这个正则上有病，也不影响正确性。
   * @param {string} input
   * @param {number} sp
   * @returns {number} 下一个候选位置，-1 表示没有
   */
  scanNext(input, sp) {
    const scan = this.scan;
    if (scan.kind === 'index') return input.indexOf(scan.ch, sp);
    scan.re.lastIndex = sp;
    const m = scan.re.exec(input);
    return m === null ? -1 : m.index;
  }

  /**
   * 只回答「有没有匹配」。语义与 exec 完全一致，少建一层结果对象。
   * @param {string} input
   * @param {number} [from]
   */
  test(input, from = 0) {
    return this.exec(input, from) !== null;
  }

  /**
   * 左端优先 + 贪婪/懒惰语义，返回与 RegExp.prototype.exec 对齐的结构。
   * @param {string} input
   * @param {number} [from]
   */
  exec(input, from = 0) {
    const prog = this.prog;
    const n = input.length;
    const prefilter = this.prefilter;

    let cur = this.clist;
    let next = this.nlist;
    cur.reset();
    next.reset();

    /** @type {Int32Array|null} */
    let best = null;
    let inject = true;
    this.steps = 0;
    this.threadsAdded = 0;

    const startAt = this.onlyStartAtZero ? Math.max(from, 0) : from;
    if (this.onlyStartAtZero && from > 0) return null;

    for (let sp = startAt; ; sp++) {
      // 线程表空着 = 没有任何候选在推进。此时用原生扫描直接跳到下一个候选起点，
      // 但只在「当前位置本来就不合格」时才付这个钱，密集合成输入上不做无用功。
      if (
        inject &&
        sp < n &&
        cur.n === 0 &&
        this.scan !== null &&
        (prefilter === null || !prefilter(input.charCodeAt(sp)))
      ) {
        const np = this.scanNext(input, sp);
        sp = np < 0 ? n : np;
      }
      if (inject && sp <= n && (!this.onlyStartAtZero || sp === 0)) {
        const code = sp < n ? input.charCodeAt(sp) : -1;
        if (code === -1 || prefilter === null || prefilter(code)) {
          this.addThread(cur, 0, sp, this.emptyCaps, input);
        }
      }
      if (cur.n === 0 && !inject) break;

      const ch = sp < n ? input.charCodeAt(sp) : -1;
      const pcs = cur.pcs;
      const capsArr = cur.caps;
      const count = cur.n;

      // 一趟扫描同时做两件事：按优先级推进字符线程；遇到第一个 MATCH 就定案。
      // 它之后的线程优先级更低，直接丢弃——这就是 leftmost-first。
      for (let i = 0; i < count; i++) {
        const pc = pcs[i];
        const inst = prog[pc];
        if (inst.op === 'match') {
          best = capsArr[i];
          inject = false;
          break;
        }
        if (ch < 0) continue;
        const set = inst.set;
        const ok = set.single >= 0 ? ch === set.single : set.test(ch);
        if (ok) this.addThread(next, pc + 1, sp + 1, capsArr[i], input);
      }

      this.steps += 1;
      if (sp >= n) break;
      if (next.n === 0 && !inject) break;
      const tmp = cur;
      cur = next;
      next = tmp;
      next.reset();
    }

    if (best === null) return null;
    const slots = new Array(this.slotCount);
    for (let i = 0; i < this.slotCount; i++) {
      const v = best[i];
      slots[i] = v < 0 ? undefined : v;
    }
    return { slots: best, groups: slots, start: best[0], end: best[1] };
  }

  /**
   * ε 闭包展开 + 线程入列，顺序即优先级
   * @param {ThreadList} list
   * @param {number} pc0
   * @param {number} pos
   * @param {Int32Array} caps0
   * @param {string} input
   */
  addThread(list, pc0, pos, caps0, input) {
    const prog = this.prog;
    const stack = this.stack;
    stack.length = 0;
    stack.push(caps0, pc0);

    while (stack.length > 0) {
      const pc = stack.pop();
      const caps = stack.pop();
      if (list.seenPc[pc] === list.gen) continue;
      list.seenPc[pc] = list.gen;

      const inst = prog[pc];
      switch (inst.op) {
        case 'char':
        case 'match':
          list.pcs[list.n] = pc;
          list.caps[list.n] = caps;
          list.n += 1;
          this.threadsAdded += 1;
          break;
        case 'jmp':
          stack.push(caps, inst.a);
          break;
        case 'split':
          // 先压低优先级分支，弹出时高优先级先走
          stack.push(caps, inst.b);
          stack.push(caps, inst.a);
          break;
        case 'save': {
          const copy =
            caps === this.emptyCaps
              ? new Int32Array(this.slotCount).fill(-1)
              : caps.slice();
          copy[inst.slot] = pos;
          stack.push(copy, pc + 1);
          break;
        }
        case 'clear': {
          const copy =
            caps === this.emptyCaps
              ? new Int32Array(this.slotCount).fill(-1)
              : caps.slice();
          for (let s = inst.from; s < inst.to; s++) copy[s] = -1;
          stack.push(copy, pc + 1);
          break;
        }
        case 'assert':
          if (this.assertPass(inst.kind, input, pos)) stack.push(caps, pc + 1);
          break;
        default:
          break;
      }
    }
  }

  /**
   * @param {string} kind
   * @param {string} input
   * @param {number} pos
   */
  assertPass(kind, input, pos) {
    switch (kind) {
      case 'start':
        return pos === 0 || (this.multiline && input.charCodeAt(pos - 1) === 0x0a);
      case 'end':
        return pos === input.length || (this.multiline && input.charCodeAt(pos) === 0x0a);
      case 'wordBoundary': {
        const before = pos > 0 && isWordCode(input.charCodeAt(pos - 1));
        const after = pos < input.length && isWordCode(input.charCodeAt(pos));
        return before !== after;
      }
      case 'notWordBoundary': {
        const before = pos > 0 && isWordCode(input.charCodeAt(pos - 1));
        const after = pos < input.length && isWordCode(input.charCodeAt(pos));
        return before === after;
      }
      default:
        return false;
    }
  }
}

/**
 * 首字符预筛：无锚模式在 1MB 文本上不该逐位置展开 ε 闭包。
 * @param {{firstSets:any[], emptyOk:boolean}} compiled
 * @returns {((code:number)=>boolean)|null}
 */
function buildPrefilter(compiled) {
  if (compiled.emptyOk) return null; // 能匹配空串，任何位置都可能命中
  const sets = compiled.firstSets;
  if (sets.length === 0) return () => false;
  const bitmap = new Uint8Array(65536);
  let marked = 0;
  for (const set of sets) {
    if (set.neg) return (code) => sets.some((s) => s.test(code));
    for (const [lo, hi] of set.ranges) {
      for (let c = lo; c <= hi; c++) {
        if (bitmap[c] === 0) {
          bitmap[c] = 1;
          marked += 1;
        }
      }
    }
  }
  if (marked > 60000) return (code) => sets.some((s) => s.test(code));
  return (code) => bitmap[code] === 1;
}

/**
 * 首字符位图 → 一跳式扫描器
 * @param {{firstSets:any[], emptyOk:boolean}} compiled
 * @returns {{kind:'index', ch:string}|{kind:'regex', re:RegExp}|null}
 */
function buildScan(compiled) {
  if (compiled.emptyOk) return null;
  const sets = compiled.firstSets;
  if (sets.length === 0) return null;
  /** @type {[number, number][]} */
  const ranges = [];
  let total = 0;
  for (const set of sets) {
    if (set.neg) return null;
    for (const [lo, hi] of set.ranges) {
      ranges.push([lo, hi]);
      total += hi - lo + 1;
      if (total > 20000) return null;
    }
  }
  if (total === 0) return null;
  if (total === 1) {
    return { kind: 'index', ch: String.fromCharCode(ranges[0][0]) };
  }
  let src = '[';
  for (const [lo, hi] of ranges) src += classEscape(lo, hi);
  src += ']';
  try {
    return { kind: 'regex', re: new RegExp(src, 'g') };
  } catch {
    return null;
  }
}

/** @param {number} lo @param {number} hi */
function classEscape(lo, hi) {
  const one = (c) => {
    if (c === 0x5c) return '\\\\';
    if (c === 0x5d) return '\\]';
    if (c === 0x5e) return '\\^';
    if (c === 0x2d) return '\\-';
    if (c < 0x20 || c > 0x7e) return '\\u' + c.toString(16).padStart(4, '0');
    return String.fromCharCode(c);
  };
  return lo === hi ? one(lo) : `${one(lo)}-${one(hi)}`;
}
