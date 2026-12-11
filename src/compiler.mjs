// AST → Thompson NFA 程序（Pike VM 字节码）。
// 每个字符类一条 char 指令，分支是 split，量词在编译期展开成循环回边。
// 这里没有任何「回溯」结构，所以执行代价 = O(输入长度 × 程序长度)。

const MAX_PROGRAM = 200000;

/**
 * @typedef {object} Inst
 * @property {'char'|'split'|'jmp'|'save'|'assert'|'match'} op
 */

export class ProgramBuilder {
  constructor() {
    /** @type {any[]} */
    this.code = [];
  }

  emit(inst) {
    if (this.code.length >= MAX_PROGRAM) {
      throw new Error(
        `编译结果超过 ${MAX_PROGRAM} 条指令：模式太大，请拆分成多次匹配`,
      );
    }
    this.code.push(inst);
    return this.code.length - 1;
  }

  compile(node) {
    switch (node.type) {
      case 'empty':
        return;
      case 'char':
        this.emit({ op: 'char', set: node.set });
        return;
      case 'assert':
        this.emit({ op: 'assert', kind: node.kind });
        return;
      case 'concat':
        for (const item of node.items) this.compile(item);
        return;
      case 'alt': {
        // 分支 i：split(next, fail) → body_i → jmp(end)
        const jumps = [];
        const n = node.branches.length;
        for (let i = 0; i < n; i++) {
          if (i < n - 1) {
            const split = this.emit({ op: 'split', a: 0, b: 0 });
            this.code[split].a = this.code.length;
            this.compile(node.branches[i]);
            jumps.push(this.emit({ op: 'jmp', a: 0 }));
            this.code[split].b = this.code.length;
          } else {
            this.compile(node.branches[i]);
          }
        }
        const end = this.code.length;
        for (const j of jumps) this.code[j].a = end;
        return;
      }
      case 'group':
        this.emit({ op: 'save', slot: node.index * 2 });
        this.compile(node.node);
        this.emit({ op: 'save', slot: node.index * 2 + 1 });
        return;
      case 'repeat':
        this.compileRepeat(node);
        return;
      default:
        throw new Error(`未知 AST 节点：${node.type}`);
    }
  }

  compileRepeat(node) {
    const { node: body, min, max, greedy } = node;

    // 零宽度断言被量词修饰：重复一次和重复 N 次完全等价，直接折叠。
    // 顺带绕开「\b? 该不该产生空迭代」这类各引擎各说各话的坑。
    if (isPureAssert(body)) {
      if (min >= 1) this.compile(body);
      return;
    }

    // ECMA-262 的 RepeatMatcher 每进入一轮迭代就清空本轮原子范围内的捕获组，
    // 否则 /(?:(a)|(b))+/ 会带着上一轮的分组值跑——JS 里该组必须是 undefined。
    const grp = groupRange(body);
    const clear = () => {
      if (grp) this.emit({ op: 'clear', from: grp[0] * 2, to: grp[1] * 2 + 2 });
    };

    for (let i = 0; i < min; i++) {
      clear();
      this.compile(body);
    }
    if (max === Infinity) {
      // L: split(body, out) ; body ; jmp L
      const split = this.emit({ op: 'split', a: 0, b: 0 });
      const bodyStart = this.code.length;
      clear();
      this.compile(body);
      this.emit({ op: 'jmp', a: split });
      const out = this.code.length;
      if (greedy) {
        this.code[split].a = bodyStart;
        this.code[split].b = out;
      } else {
        this.code[split].a = out;
        this.code[split].b = bodyStart;
      }
      return;
    }

    /** @type {number[]} */
    const splits = [];
    for (let i = min; i < max; i++) {
      const split = this.emit({ op: 'split', a: 0, b: 0 });
      splits.push(split);
      this.code[split].a = this.code.length;
      clear();
      this.compile(body);
    }
    const out = this.code.length;
    for (const split of splits) this.code[split].b = out;
    if (!greedy) {
      for (const split of splits) {
        const a = this.code[split].a;
        this.code[split].a = out;
        this.code[split].b = a;
      }
    }
  }
}

/**
 * 子树里捕获组编号的范围 [min, max]，没有分组返回 null
 * @param {any} node
 * @returns {[number, number]|null}
 */
export function groupRange(node) {
  let lo = Infinity;
  let hi = -1;
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    switch (n.type) {
      case 'group':
        lo = Math.min(lo, n.index);
        hi = Math.max(hi, n.index);
        walk(n.node);
        break;
      case 'concat':
        for (const it of n.items) walk(it);
        break;
      case 'alt':
        for (const b of n.branches) walk(b);
        break;
      case 'repeat':
        walk(n.node);
        break;
      default:
        break;
    }
  };
  walk(node);
  return hi < 0 ? null : [lo, hi];
}

/**
 * 断言相关 AST 是否只由零宽度断言构成（含非捕获分组包裹）
 * @param {any} node
 * @returns {boolean}
 */export function isPureAssert(node) {
  if (!node) return false;
  if (node.type === 'assert') return true;
  if (node.type === 'group') return isPureAssert(node.node);
  if (node.type === 'concat') return node.items.every(isPureAssert);
  if (node.type === 'empty') return true;
  return false;
}

/**
 * @param {any} ast
 */
export function compile(ast) {
  const b = new ProgramBuilder();
  b.emit({ op: 'save', slot: 0 });
  b.compile(ast);
  b.emit({ op: 'save', slot: 1 });
  b.emit({ op: 'match' });
  const prog = b.code;
  const meta = analyze(prog);
  return { prog, ...meta };
}

/**
 * 静态分析：能吃掉第一个字符的集合（前缀预筛）、是否能匹配空串、
 * 以及是否被 `^` 钉死在开头（免去全串扫描）。
 * @param {any[]} prog
 */
export function analyze(prog) {
  /** @type {Set<number>|null} */
  const seen = new Set();
  /** @type {any[]} */
  const firstSets = [];
  let emptyOk = false;
  let anchoredStart = false;

  /** 从 pc 出发走完所有 ε 边 */
  const walk = (pc) => {
    const stack = [pc];
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      const inst = prog[cur];
      if (!inst) continue;
      switch (inst.op) {
        case 'char':
          firstSets.push(inst.set);
          break;
        case 'match':
          emptyOk = true;
          break;
        case 'jmp':
          stack.push(inst.a);
          break;
        case 'split':
          stack.push(inst.a);
          stack.push(inst.b);
          break;
        case 'save':
          stack.push(cur + 1);
          break;
        case 'clear':
          stack.push(cur + 1);
          break;
        case 'assert':
          if (inst.kind === 'start') anchoredStart = true;
          stack.push(cur + 1);
          break;
        default:
          break;
      }
    }
  };
  walk(0);

  return { firstSets, emptyOk, anchoredStart };
}

/** 反汇编，用于 `katana why <pattern>` 与调试 */
export function disasm(result) {
  const { prog } = result;
  const pad = String(prog.length - 1).length;
  const lines = [];
  for (let pc = 0; pc < prog.length; pc++) {
    const inst = prog[pc];
    const idx = String(pc).padStart(pad, ' ');
    let body;
    switch (inst.op) {
      case 'char': body = `CHAR   ${inst.set.toString()}`; break;
      case 'split': body = `SPLIT  ${inst.a} , ${inst.b}`; break;
      case 'jmp': body = `JMP    ${inst.a}`; break;
      case 'save': body = `SAVE   slot ${inst.slot}`; break;
      case 'clear': body = `CLEAR  slots [${inst.from}, ${inst.to})`; break;
      case 'assert': body = `ASSERT ${inst.kind}`; break;
      case 'match': body = 'MATCH'; break;
      default: body = String(inst.op);
    }
    lines.push(`${idx}  ${body}`);
  }
  return lines.join('\n');
}
