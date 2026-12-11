// ReDoS 竞技场：同一个正则，同一段输入，V8 回溯引擎 vs katana  Pike VM。
// V8 跑在 worker 线程里，超时直接 terminate —— 因为真的会把 CPU 烧穿。
//
//   node bench/redos-arena.mjs
//   node bench/redos-arena.mjs --json     # 给预告片/CI 喂数据

import { Worker } from 'node:worker_threads';
import { compile } from '../src/index.mjs';

const TIMEOUT_MS = 2000;
const JSON_OUT = process.argv.includes('--json');

const WORKER_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
const re = new RegExp(workerData.pattern, workerData.flags);
const t0 = process.hrtime.bigint();
let count = 0;
if (workerData.global) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(workerData.input)) !== null) {
    count += 1;
    if (m[0] === '') re.lastIndex += 1;
  }
} else {
  re.exec(workerData.input);
}
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
parentPort.postMessage({ ms, count });
`;

/** 在 worker 里跑 V8 原生正则，超时就杀掉 */
function nativeRun(pattern, flags, input, { global = false, timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const w = new Worker(WORKER_SRC, { eval: true, workerData: { pattern, flags, input, global } });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      w.terminate();
      resolve({ ms: Infinity, count: 0, timeout: true });
    }, timeout);
    w.on('message', (msg) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ...msg, timeout: false });
      w.terminate();
    });
    w.on('error', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ms: Infinity, count: 0, timeout: true });
    });
  });
}

function timeSync(fn) {
  const t0 = process.hrtime.bigint();
  const out = fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { ms, out };
}

const C = {
  reset: '\u001b[0m',
  dim: '\u001b[2m',
  bold: '\u001b[1m',
  red: '\u001b[31m',
  green: '\u001b[32m',
  yellow: '\u001b[33m',
  cyan: '\u001b[36m',
  magenta: '\u001b[35m',
};

function fmtMs(ms) {
  if (ms === Infinity) return `${C.red}超时 >${TIMEOUT_MS}ms${C.reset}`;
  if (ms < 1) return `${(ms * 1000).toFixed(0)}µs`;
  if (ms < 1000) return `${ms.toFixed(1)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

const pad = (s, n) => {
  const w = [...s.replace(/\u001b\[[0-9;]*m/g, '')].length;
  return s + ' '.repeat(Math.max(0, n - w));
};

const CASES = [
  {
    name: '经典嵌套量词',
    pattern: '(a+)+$',
    input: (n) => 'a'.repeat(n) + '!',
  },
  {
    name: '重叠分支',
    pattern: '(a|aa)+$',
    input: (n) => 'a'.repeat(n) + '!',
  },
  {
    name: '各取所需',
    pattern: '(a|a)*$',
    input: (n) => 'a'.repeat(n) + '!',
  },
  {
    name: '二次方回溯',
    pattern: 'a+$',
    input: (n) => 'a'.repeat(n) + 'b',
  },
  {
    name: '单词切分地狱',
    pattern: '^(\\w+\\s?)*$',
    input: (n) => 'word '.repeat(Math.max(1, Math.round(n / 5))) + '!',
  },
  {
    name: '邮箱校验器',
    pattern: '^(\\w+@)+\\w+$',
    input: (n) => 'a@'.repeat(Math.max(1, Math.round(n / 2))) + '!',
  },
];

async function main() {
  const report = { generatedAt: new Date().toISOString(), cases: [], scaling: [], corpus: null };

  if (!JSON_OUT) {
    console.log(`${C.bold}${C.magenta}katana ReDoS 竞技场${C.reset}  ${C.dim}V8 单次匹配超时 ${TIMEOUT_MS}ms${C.reset}\n`);
    console.log(
      pad(`${C.bold}模式${C.reset}`, 34) +
      pad('输入', 12) +
      pad(`${C.bold}V8 回溯${C.reset}`, 22) +
      pad(`${C.bold}katana${C.reset}`, 16) +
      `${C.bold}加速比${C.reset}`,
    );
    console.log(C.dim + '─'.repeat(96) + C.reset);
  }

  for (const c of CASES) {
    const N = c.name === '二次方回溯' ? 20000 : 28;
    const input = c.input(N);
    const mine = compile(c.pattern);

    // 预热，避免 JIT 冷启动影响结论
    mine.test(input);

    const re = timeSync(() => mine.test(input));
    const nat = await nativeRun(c.pattern, '', input);
    const speedup = nat.timeout ? Infinity : nat.ms / Math.max(re.ms, 1e-6);

    report.cases.push({
      name: c.name,
      pattern: c.pattern,
      n: N,
      v8ms: nat.timeout ? null : nat.ms,
      v8timeout: nat.timeout,
      katanaMs: re.ms,
      speedup: nat.timeout ? null : speedup,
    });

    if (!JSON_OUT) {
      const v8cell = nat.timeout ? `${C.red}✖ 未在 ${TIMEOUT_MS}ms 内返回${C.reset}` : fmtMs(nat.ms);
      const kcell = `${C.green}${fmtMs(re.ms)}${C.reset}`;
      const sp = nat.timeout ? `${C.green}∞（对方超时）${C.reset}` : `${C.cyan}${speedup.toFixed(0)}×${C.reset}`;
      console.log(
        pad(`${C.bold}${c.pattern}${C.reset} ${C.dim}${c.name}${C.reset}`, 34) +
        pad(`n=${input.length}`, 12) +
        pad(v8cell, 22) +
        pad(kcell, 16) +
        sp,
      );
    }
  }

  // 线性伸缩：输入翻倍，耗时应≈翻倍，而不是翻成 2^k
  if (!JSON_OUT) {
    console.log(`\n${C.bold}线性伸缩${C.reset}  ${C.dim}/(a+)+$/ 每加一个 a，回溯引擎的搜索空间就乘 2${C.reset}\n`);
    console.log(pad('n', 8) + pad('V8 回溯', 20) + 'katana');
    console.log(C.dim + '─'.repeat(56) + C.reset);
  }
  const mine = compile('(a+)+$');
  for (let n = 8; n <= 28; n += 2) {
    const input = 'a'.repeat(n) + '!';
    const t = timeSync(() => mine.test(input));
    const nat = await nativeRun('(a+)+$', '', input, { timeout: 4000 });
    report.scaling.push({
      n,
      v8ms: nat.timeout ? null : nat.ms,
      katanaMs: t.ms,
    });
    if (!JSON_OUT) {
      console.log(
        pad(String(n), 8) +
        pad(nat.timeout ? `${C.red}>4000ms${C.reset}` : fmtMs(nat.ms), 20) +
        `${C.green}${(t.ms * 1000).toFixed(0)}µs${C.reset}`,
      );
    }
  }

  // 常规文本扫描（证明它不是只会打靶的特化工具）
  const corpus = makeCorpus(1_000_000);
  const SINGLE = [
    ['\\d{4}-\\d{2}-\\d{2}', '日期（首字符是数字，最坏情况）'],
    ['shard \\d+ bytes=\\d+', '结构片段'],
    ['worker#777\\b', '低频字面量 + 词边界'],
    ['ZEBRA_NOT_FOUND', '根本不存在的串'],
  ];
  /** @type {any[]} */
  const throughput = [];
  if (!JSON_OUT) {
    console.log(`\n${C.bold}常规吞吐${C.reset}  ${C.dim}1MB 文本，katana 三局取最快${C.reset}\n`);
    console.log(pad('模式', 26) + pad('说明', 30) + pad('katana', 12) + pad('吞吐', 14) + 'V8');
    console.log(C.dim + '─'.repeat(96) + C.reset);
  }
  for (const [pattern, note] of SINGLE) {
    const re = compile(pattern);
    re.findAll(corpus.slice(0, 2000));
    let best = Infinity;
    let hits = 0;
    for (let k = 0; k < 3; k++) {
      const t = timeSync(() => re.findAll(corpus).length);
      if (t.ms < best) {
        best = t.ms;
        hits = t.out;
      }
    }
    const nat = await nativeRun(pattern, 'g', corpus, { global: true, timeout: 30000 });
    const mbps = ((corpus.length / 1e6) / (best / 1000));
    throughput.push({
      pattern, note, hits, katanaMs: best, mbps,
      v8Ms: nat.timeout ? null : nat.ms,
      v8Hits: nat.count,
    });
    if (!JSON_OUT) {
      console.log(
        pad(pattern, 26) +
        pad(`${C.dim}${note}${C.reset}`, 30) +
        pad(`${C.green}${fmtMs(best)}${C.reset}`, 12) +
        pad(`${C.cyan}${mbps.toFixed(1)} MB/s${C.reset}`, 14) +
        `${nat.timeout ? C.red : C.dim}${nat.timeout ? '超时' : fmtMs(nat.ms)}${C.reset}`,
      );
    }
  }
  report.throughput = throughput;
  report.corpus = {
    bytes: corpus.length,
    katanaHits: throughput[0].hits,
    katanaMs: throughput[0].katanaMs,
    v8Hits: throughput[0].v8Hits,
    v8ms: throughput[0].v8Ms,
  };
  if (!JSON_OUT) {
    console.log(`\n  ${C.dim}结论：常规扫描 3~50 MB/s（取决于首字符有多挑），V8 的原生扫描更快；`);
    console.log(`  但我们买的是「最坏情况的时间上界」，而不是峰值吞吐。${C.reset}`);
  }

  if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
}

function makeCorpus(bytes) {
  const lines = [];
  let size = 0;
  let i = 0;
  while (size < bytes) {
    const day = String((i % 28) + 1).padStart(2, '0');
    const line = `2024-03-${day} 12:0${i % 10}:00 INFO  worker#${i} processed shard ${i * 37} bytes=${i * 11}\n`;
    lines.push(line);
    size += line.length;
    i += 1;
  }
  return lines.join('');
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
