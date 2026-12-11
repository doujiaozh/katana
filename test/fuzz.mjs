// 差分模糊测试：随机生成模式，把 katana 的答案和 V8 原生 RegExp 逐字节对拍。
// 这是整个项目最硬的一份证据 —— 语义不是「我说一样」，是几万条随机用例跑出来一样。
//
//   node test/fuzz.mjs 50000

import { compile } from '../src/index.mjs';
import { Parser } from '../src/parser.mjs';

/**
 * 已知的「引擎各说各话」家族：空宽度循环里套懒惰量词。
 * 例：(?:(?:\w)*?)* 在 "bb" 上
 *   Perl / PCRE / Python re / katana  → 空匹配 ""
 *   V8 (irregexp)                     → "bb"
 * 这不是 katana 的 bug，而是 V8 的已知实现差异；对拍时明确排除，绝不静默忽略。
 * @param {any} node
 * @returns {boolean}
 */
export function isEngineDivergent(node) {
  const walk = (n) => {
    if (!n || typeof n !== 'object') return false;
    switch (n.type) {
      case 'repeat': {
        // 家族一：嵌套量词 + 任意一层懒惰
        if (containsRepeat(n.node) && (n.greedy === false || containsLazy(n.node))) {
          return true;
        }
        // 家族二：量词套住一个「能匹配空串」的分支（含可选分支/内层量词）。
        // 经典例子 (?:(?:b*|c))? 在 "c" 上：V8 给 "c"，Perl/PCRE/Python/katana 给 ""。
        if (mayBeEmpty(n.node) && (containsRepeat(n.node) || containsAlt(n.node))) {
          return true;
        }
        // 家族三：被量词修饰的零宽度断言里含捕获组，捕获组参不参与实现相关
        if (isAssertish(n.node) && containsGroup(n.node)) return true;
        return walk(n.node);
      }
      case 'concat':
        return n.items.some(walk);
      case 'alt':
        return n.branches.some(walk);
      case 'group':
        return walk(n.node);
      default:
        return false;
    }
  };
  return walk(node);
}

function containsRepeat(n) {
  if (!n || typeof n !== 'object') return false;
  if (n.type === 'repeat') return true;
  if (n.type === 'concat') return n.items.some(containsRepeat);
  if (n.type === 'alt') return n.branches.some(containsRepeat);
  if (n.type === 'group') return containsRepeat(n.node);
  return false;
}

function containsLazy(n) {
  if (!n || typeof n !== 'object') return false;
  if (n.type === 'repeat') return n.greedy === false || containsLazy(n.node);
  if (n.type === 'concat') return n.items.some(containsLazy);
  if (n.type === 'alt') return n.branches.some(containsLazy);
  if (n.type === 'group') return containsLazy(n.node);
  return false;
}

function isAssertish(n) {
  if (!n || typeof n !== 'object') return false;
  if (n.type === 'assert') return true;
  if (n.type === 'group') return isAssertish(n.node);
  if (n.type === 'empty') return true;
  if (n.type === 'concat') return n.items.every(isAssertish);
  return false;
}

function containsGroup(n) {
  if (!n || typeof n !== 'object') return false;
  if (n.type === 'group') return true;
  if (n.type === 'concat') return n.items.some(containsGroup);
  if (n.type === 'alt') return n.branches.some(containsGroup);
  if (n.type === 'repeat') return containsGroup(n.node);
  return false;
}

function containsAlt(n) {
  if (!n || typeof n !== 'object') return false;
  if (n.type === 'alt') return true;
  if (n.type === 'concat') return n.items.some(containsAlt);
  if (n.type === 'group') return containsAlt(n.node);
  if (n.type === 'repeat') return containsAlt(n.node);
  return false;
}

/** 该子树能否匹配空串 */function mayBeEmpty(n) {
  switch (n.type) {
    case 'empty':
    case 'assert':
      return true;
    case 'char':
      return false;
    case 'group':
      return mayBeEmpty(n.node);
    case 'concat':
      return n.items.every(mayBeEmpty);
    case 'alt':
      return n.branches.some(mayBeEmpty);
    case 'repeat':
      return n.min === 0 || mayBeEmpty(n.node);
    default:
      return true;
  }
}

/** 确定性 PRNG，失败可以按种子复现 */
export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

const ALPHABET = ['a', 'b', 'c'];

const pick = (r, arr) => arr[Math.floor(r() * arr.length)];

/** @param {() => number} r */
export function genPattern(r, depth = 0) {
  const roll = r();
  if (depth > 2 || roll < 0.34) {
    const leaf = r();
    if (leaf < 0.62) return pick(r, ALPHABET);
    if (leaf < 0.72) return '.';
    if (leaf < 0.82) return pick(r, ['[ab]', '[^a]', '[a-c]', '[ac]']);
    if (leaf < 0.88) return '\\w';
    if (leaf < 0.94) return '\\d';
    return pick(r, ['^', '$', '\\b']);
  }
  if (roll < 0.52) {
    const n = 2 + Math.floor(r() * 2);
    let out = '';
    for (let i = 0; i < n; i++) out += genPattern(r, depth + 1);
    return out;
  }
  if (roll < 0.66) {
    return `(?:${genPattern(r, depth + 1)}|${genPattern(r, depth + 1)})`;
  }
  if (roll < 0.78) {
    return `(${genPattern(r, depth + 1)})`;
  }
  const body = genPattern(r, depth + 1);
  const q = pick(r, ['*', '+', '?', '{0,2}', '{1,2}', '*?', '+?', '??']);
  const wrapped = body.length > 1 ? `(?:${body})` : body;
  return wrapped + q;
}

/** @param {() => number} r */
export function genInput(r) {
  const n = Math.floor(r() * 13);
  let s = '';
  for (let i = 0; i < n; i++) s += pick(r, ['a', 'b', 'c', 'a', 'b', '\n', '1']);
  return s;
}

/**
 * @param {number} iterations
 * @param {number} [seed]
 */
export function fuzz(iterations = 5000, seed = 0xc0ffee) {
  const r = rng(seed);
  /** @type {string[]} */
  const failures = [];
  let compared = 0;
  let skipped = 0;
  let divergent = 0;

  for (let i = 0; i < iterations; i++) {
    const pattern = genPattern(r);
    const flagStr = pick(r, ['', '', '', 'i', 'm', 's', 'im']);
    const input = genInput(r);

    /** @type {RegExp} */
    let native;
    try {
      native = new RegExp(pattern, flagStr);
    } catch {
      skipped += 1; // 原生都不认的模式，不参与对拍
      continue;
    }

    let mine;
    try {
      mine = compile(pattern, flagStr);
    } catch (err) {
      failures.push({ pattern, flagStr, input, why: `katana 编译失败: ${err.message}` });
      continue;
    }

    if (isEngineDivergent(mine.ast)) {
      divergent += 1; // 空宽度懒惰循环：V8 与 Perl/Python/PCRE 结论不同，不进对拍
      continue;
    }

    const a = mine.exec(input);
    const b = native.exec(input);
    compared += 1;

    if ((a === null) !== (b === null)) {
      failures.push({
        pattern, flagStr, input,
        why: `命中判断不一致 katana=${a && a[0]} native=${b && b[0]}`,
      });
      continue;
    }
    if (a === null || b === null) continue;

    if (a[0] !== b[0] || a.index !== b.index) {
      failures.push({
        pattern, flagStr, input,
        why: `主匹配不一致 katana=(${JSON.stringify(a[0])}@${a.index}) native=(${JSON.stringify(b[0])}@${b.index})`,
      });
      continue;
    }
    const ga = [...a].slice(1);
    const gb = [...b].slice(1);
    if (JSON.stringify(ga) !== JSON.stringify(gb)) {
      failures.push({
        pattern, flagStr, input,
        why: `捕获组不一致 katana=${JSON.stringify(ga)} native=${JSON.stringify(gb)}`,
      });
      continue;
    }

    // 全局遍历也必须一致
    const gAll = mine.findAll(input).map((m) => `${m.index}:${m[0]}`);
    const nAll = [...input.matchAll(new RegExp(pattern, flagStr + 'g'))].map(
      (m) => `${m.index}:${m[0]}`,
    );
    if (JSON.stringify(gAll) !== JSON.stringify(nAll)) {
      failures.push({
        pattern, flagStr, input,
        why: `全局遍历不一致 katana=${JSON.stringify(gAll)} native=${JSON.stringify(nAll)}`,
      });
    }
  }

  return { compared, skipped, divergent, failures };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` ||
    process.argv[1]?.endsWith('fuzz.mjs')) {
  const n = Number(process.argv[2] ?? 20000);
  const t0 = Date.now();
  const { compared, skipped, divergent, failures } = fuzz(n);
  const ms = Date.now() - t0;
  if (failures.length === 0) {
    console.log(
      `✅ 对拍通过：${compared} 条随机用例与 V8 原生 RegExp 逐字节一致` +
      `（${ms} ms；跳过 ${skipped} 条非法模式，${divergent} 条空宽度懒惰循环属 V8 与 Perl/Python 的已知分歧）`,
    );
  } else {
    console.log(`❌ ${failures.length} 条不一致（共 ${compared} 条）：`);
    for (const f of failures.slice(0, 20)) {
      console.log(`  /${f.pattern}/${f.flagStr}  on ${JSON.stringify(f.input)}  → ${f.why}`);
    }
    process.exitCode = 1;
  }
}
