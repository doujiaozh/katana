// 字符集合（区间形式），编译成「低位查表 + 高位区间扫描」的测试结构。
// 为什么要自己写：JS 正则的字符类是引擎内部的，而我们连状态机都得自己造。

export class CharSet {
  /**
   * @param {[number, number][]} ranges 闭区间列表（UTF-16 code unit）
   * @param {boolean} neg 是否取反
   */
  constructor(ranges, neg = false) {
    const sorted = ranges
      .filter((r) => r[0] <= r[1])
      .slice()
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    /** @type {[number, number][]} */
    const merged = [];
    for (const [lo, hi] of sorted) {
      const last = merged[merged.length - 1];
      if (last && lo <= last[1] + 1) {
        if (hi > last[1]) last[1] = hi;
      } else {
        merged.push([lo, hi]);
      }
    }

    this.ranges = merged;
    this.neg = neg;

    // 0..255 的位图，命中率最高的路径压成一次数组访问
    this.low = new Uint8Array(256);
    for (const [lo, hi] of merged) {
      const from = Math.max(lo, 0);
      const to = Math.min(hi, 255);
      for (let c = from; c <= to; c++) this.low[c] = 1;
    }

    // 单字符集合是整个解析器里最热的指令，缓存成整数便于 VM 直接比较
    this.single =
      !neg && merged.length === 1 && merged[0][0] === merged[0][1]
        ? merged[0][0]
        : -1;
  }

  /** @param {number} code */
  test(code) {
    if (code < 256) return (this.low[code] === 1) !== this.neg;
    let hit = false;
    for (let i = 0; i < this.ranges.length; i++) {
      const r = this.ranges[i];
      if (code >= r[0] && code <= r[1]) {
        hit = true;
        break;
      }
    }
    return hit !== this.neg;
  }

  get isEmpty() {
    return this.ranges.length === 0 && !this.neg;
  }

  /** 数学意义上的补集 */
  complement() {
    return new CharSet(this.ranges, !this.neg);
  }

  toString() {
    const body = this.ranges
      .map(([lo, hi]) => {
        const a = esc(lo);
        return lo === hi ? a : `${a}-${esc(hi)}`;
      })
      .join('');
    return `[${this.neg ? '^' : ''}${body}]`;
  }
}

/** @param {number} c */
export function esc(c) {
  if (c === 0x0a) return '\\n';
  if (c === 0x0d) return '\\r';
  if (c === 0x09) return '\\t';
  if (c === 0x5c) return '\\\\';
  if (c === 0x5d) return '\\]';
  if (c === 0x5e) return '\\^';
  if (c === 0x2d) return '\\-';
  if (c < 0x20 || c > 0x7e) return '\\u' + c.toString(16).padStart(4, '0');
  return String.fromCharCode(c);
}

export const DIGIT = () => new CharSet([[0x30, 0x39]]);
export const WORD = () =>
  new CharSet([
    [0x30, 0x39],
    [0x41, 0x5a],
    [0x5f, 0x5f],
    [0x61, 0x7a],
  ]);
export const SPACE = () =>
  new CharSet([
    [0x09, 0x0d],
    [0x20, 0x20],
    [0xa0, 0xa0],
    [0x1680, 0x1680],
    [0x2000, 0x200a],
    [0x2028, 0x2029],
    [0x202f, 0x202f],
    [0x205f, 0x205f],
    [0x3000, 0x3000],
    [0xfeff, 0xfeff],
  ]);
export const DOT = () =>
  new CharSet([
    [0x00, 0x09],
    [0x0b, 0xffff],
  ]);

export const isWordCode = (c) =>
  (c >= 0x30 && c <= 0x39) ||
  (c >= 0x41 && c <= 0x5a) ||
  (c >= 0x61 && c <= 0x7a) ||
  c === 0x5f;
