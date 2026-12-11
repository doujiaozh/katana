#!/usr/bin/env node
// katana CLI：把「这个正则到底会不会炸」变成一个可以当场执行的问题。
//
//   katana test '(a+)+$' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!'
//   katana disasm '(\w+)@(\w+)'
//   katana scan '\d{4}-\d{2}-\d{2}' access.log
//   katana bench

import { readFileSync } from 'node:fs';
import { compile, RegexSyntaxError } from '../src/index.mjs';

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

const args = process.argv.slice(2);
const cmd = args[0];

function help() {
  console.log(`
${C.bold}${C.magenta}katana${C.reset} ${C.dim}线性时间正则引擎${C.reset}   v0.1.0

${C.bold}用法${C.reset}
  katana test    <pattern> [文本…]      匹配一次，打印结果与耗时
  katana exec    <pattern> [文本…]      打印完整捕获组
  katana scan    <pattern> <文件路径>   扫描文件，输出所有命中行
  katana disasm  <pattern>              反汇编成 NFA 程序（看看它凭什么不回溯）
  katana bench                          跑 ReDoS 竞技场（V8 会超时，做好心理准备）
  katana fuzz    [次数]                 与 V8 原生 RegExp 差分对拍

${C.bold}选项${C.reset}
  -i -m -s        修饰符（忽略大小写 / 多行 / 点匹配换行）
  --file <path>   从文件读输入
  --stdin         从标准输入读输入
  --no-color      关闭颜色

${C.bold}示例${C.reset}
  ${C.dim}# 这条正则能让任意一个 Node 服务卡死 30 秒以上${C.reset}
  katana test '(a+)+$' 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!'

  ${C.dim}# 看看它被编译成了什么${C.reset}
  katana disasm '(\\w+)@(\\w+)'
`);
}

const NO_COLOR = args.includes('--no-color') || process.env.NO_COLOR !== undefined;
if (NO_COLOR) for (const k of Object.keys(C)) C[k] = '';

function parseFlags(rest) {
  let flags = '';
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '-i' || a === '-m' || a === '-s') flags += a[1];
    else if (a === '--no-color' || a === '--stdin') continue;
    else if (a === '--file') {
      positional.push({ file: rest[i + 1] });
      i += 1;
    } else positional.push(a);
  }
  return { flags, positional };
}

function readInput(positional) {
  const fileArg = positional.find((p) => typeof p === 'object' && p.file);
  if (fileArg) return readFileSync(fileArg.file, 'utf8');
  const text = positional.filter((p) => typeof p === 'string');
  if (text.length > 0) return text.join(' ');
  if (args.includes('--stdin') || !process.stdin.isTTY) {
    try {
      return readFileSync(0, 'utf8');
    } catch {
      return '';
    }
  }
  return '';
}

function ms(ns) {
  if (ns < 1e6) return `${(ns / 1e3).toFixed(1)}µs`;
  return `${(ns / 1e6).toFixed(2)}ms`;
}

function fail(err) {
  if (err instanceof RegexSyntaxError) {
    console.error(`${C.red}✖ 编译失败${C.reset} ${err.message}`);
    process.exitCode = 2;
  } else {
    throw err;
  }
}

function main() {
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    help();
    return;
  }
  if (cmd === 'version' || cmd === '--version') {
    console.log('katana 0.1.0');
    return;
  }
  if (cmd === 'bench') {
    import('../bench/redos-arena.mjs');
    return;
  }
  if (cmd === 'fuzz') {
    import('../test/fuzz.mjs').then((m) => {
      const n = Number(args[1] ?? 20000);
      const r = m.fuzz(n);
      if (r.failures.length === 0) {
        console.log(`${C.green}✔${C.reset} 对拍通过 ${r.compared} 条（跳过非法模式 ${r.skipped}，引擎分歧 ${r.divergent}）`);
      } else {
        console.error(`${C.red}✖${C.reset} ${r.failures.length} 条不一致`);
        for (const f of r.failures.slice(0, 10)) console.error(`  /${f.pattern}/ ${f.why}`);
        process.exitCode = 1;
      }
    });
    return;
  }

  const rest = args.slice(1);
  const pattern = typeof rest[0] === 'string' && !rest[0].startsWith('--') ? rest[0] : null;
  if (pattern === null) {
    console.error(`${C.red}✖ 缺少模式${C.reset}`);
    process.exitCode = 2;
    return;
  }
  const { flags, positional } = parseFlags(rest.slice(1));

  let re;
  try {
    re = compile(pattern, flags);
  } catch (err) {
    fail(err);
    return;
  }

  if (cmd === 'disasm') {
    console.log(`${C.bold}program${C.reset} ${C.dim}/${re.source}/${re.flags}  (${re.program.prog.length} 条指令, ${re.groupCount} 个捕获组)${C.reset}\n`);
    console.log(re.disasm());
    console.log(
      `\n${C.dim}没有 JMP 回退到已消费的输入 → 没有回溯 → 代价恒为 O(n × 程序长度)${C.reset}`,
    );
    return;
  }

  if (cmd === 'scan') {
    const fileArg = positional.find((p) => typeof p === 'object');
    const file = fileArg ? fileArg.file : positional[0];
    if (!file) {
      console.error(`${C.red}✖ scan 需要一个文件路径${C.reset}`);
      process.exitCode = 2;
      return;
    }
    const text = readFileSync(file, 'utf8');
    const t0 = process.hrtime.bigint();
    const hits = re.findAll(text);
    const msTaken = Number(process.hrtime.bigint() - t0) / 1e6;
    for (const m of hits) {
      const lineStart = text.lastIndexOf('\n', m.index - 1) + 1;
      const lineEnd = text.indexOf('\n', m.index);
      const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
      const row = text.slice(0, m.index).split('\n').length;
      console.log(`${C.dim}${row}:${m.index - lineStart}${C.reset} ${line}`);
    }
    console.log(
      `\n${C.green}${hits.length}${C.reset} 处命中，${(text.length / 1e6).toFixed(2)} MB 扫完用了 ${msTaken.toFixed(2)}ms` +
      ` ${C.dim}(${((text.length / 1e6) / (msTaken / 1000)).toFixed(1)} MB/s)${C.reset}`,
    );
    return;
  }

  const input = readInput(positional);
  const t0 = process.hrtime.bigint();
  const m = re.exec(input);
  const ns = Number(process.hrtime.bigint() - t0);

  if (cmd === 'test') {
    if (m === null) {
      console.log(`${C.red}✖ 不匹配${C.reset}  ${C.dim}${ms(ns)}  ${re.stats.steps} 步 / ${re.stats.threads} 个线程${C.reset}`);
      process.exitCode = 1;
      return;
    }
    console.log(`${C.green}✔ 匹配${C.reset} ${C.bold}${JSON.stringify(m[0])}${C.reset} @ ${m.index}`);
    console.log(`${C.dim}耗时 ${ms(ns)}；推进 ${re.stats.steps} 个输入位置、唤醒 ${re.stats.threads} 个 NFA 线程（与输入长度同阶）${C.reset}`);
    return;
  }

  if (cmd === 'exec') {
    if (m === null) {
      console.log('null');
      process.exitCode = 1;
      return;
    }
    console.log(`${C.bold}match${C.reset}   ${JSON.stringify(m[0])}  ${C.dim}@${m.index}${C.reset}`);
    for (let i = 1; i <= re.groupCount; i++) {
      console.log(`${C.bold}group${C.reset} ${i}   ${m[i] === undefined ? `${C.dim}undefined${C.reset}` : JSON.stringify(m[i])}`);
    }
    if (m.groups) {
      for (const [k, v] of Object.entries(m.groups)) console.log(`${C.bold}name${C.reset}  ${k} = ${JSON.stringify(v)}`);
    }
    console.log(`${C.dim}耗时 ${ms(ns)}${C.reset}`);
    return;
  }

  console.error(`${C.red}✖ 未知命令 "${cmd}"${C.reset}，试试 katana help`);
  process.exitCode = 2;
}

main();
