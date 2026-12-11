// 单元测试：语义正确性、线性复杂度、以及对 V8 的差分对拍。
//   node --test test/

import test from 'node:test';
import assert from 'node:assert/strict';
import { compile, RegexSyntaxError } from '../src/index.mjs';
import { fuzz } from './fuzz.mjs';

const ns = () => process.hrtime.bigint();
const msOf = (a, b) => Number(b - a) / 1e6;

test('字面量、字符类、量词的基本语义', () => {
  const table = [
    ['abc', '', 'xxabcxx', 'abc', 2],
    ['a+', '', 'xxaaax', 'aaa', 2],
    ['[a-c]+', '', 'zzabcabcz', 'abcabc', 2],
    ['[^a-z]+', '', 'abc123ABC', '123ABC', 3],
    ['a.c', '', 'abc', 'abc', 0],
    ['x{2,3}', '', 'xxxxx', 'xxx', 0],
    ['colou?r', '', 'color colour', 'color', 0],
    ['a{0,2}b', '', 'aab', 'aab', 0],
    ['\\d+', '', 'abc123', '123', 3],
    ['.*end', '', 'the end', 'the end', 0],
    ['', '', 'abc', '', 0],
    ['a?', '', 'bbb', '', 0],
    ['a|ab', '', 'ab', 'a', 0],
    ['ab|a', '', 'ab', 'ab', 0],
    ['.*', '', 'line', 'line', 0],
  ];
  for (const [p, f, s, want, wantIndex] of table) {
    const m = compile(p, f).exec(s);
    assert.ok(m, `${p} 应该匹配 ${JSON.stringify(s)}`);
    assert.equal(m[0], want, `${p} on ${JSON.stringify(s)}`);
    assert.equal(m.index, wantIndex, `${p} 的 index`);
  }
});

test('贪婪与懒惰：左端优先 + 最长/最短', () => {
  const cases = [
    ['a.*', 'a12345', 'a12345'],
    ['a.*?', 'a12345', 'a'],
    ['<.+>', '<a><b>', '<a><b>'],
    ['<.+?>', '<a><b>', '<a>'],
    ['a+?', 'aaaa', 'a'],
    ['a{2,4}?', 'aaaaa', 'aa'],
  ];
  for (const [p, s, want] of cases) {
    assert.equal(compile(p).exec(s)[0], want, p);
    assert.equal(new RegExp(p).exec(s)[0], want, `${p} 与 V8 对齐前提`);
  }
});

test('捕获组、命名组、可选组为 undefined', () => {
  const re = compile('(?<user>\\w+)@(?<host>\\w+)');
  const m = re.exec('hello bob@example');
  assert.equal(m[0], 'bob@example');
  assert.equal(m[1], 'bob');
  assert.equal(m[2], 'example');
  assert.deepEqual(m.groups, { user: 'bob', host: 'example' });
  assert.equal(m.index, 6);

  const opt = compile('(a)(b)?');
  const om = opt.exec('za');
  assert.equal(om[1], 'a');
  assert.equal(om[2], undefined);
});

test('锚点与词边界', () => {
  assert.equal(compile('^abc').exec('abcdef')[0], 'abc');
  assert.equal(compile('^abc').exec('xabc'), null);
  assert.equal(compile('abc$').exec('xxabc')[0], 'abc');
  assert.equal(compile('abc$').exec('abcx'), null);
  assert.equal(compile('^b', 'm').exec('a\nb')[0], 'b');
  assert.equal(compile('^b').exec('a\nb'), null);
  const wb = compile('\\bfoo\\b');
  assert.equal(wb.exec('a foo b')[0], 'foo');
  assert.equal(wb.exec('food'), null);
});

test('修饰符 i / s', () => {
  assert.equal(compile('HELLO', 'i').exec('say hello')[0], 'hello');
  assert.equal(compile('a.c', 's').exec('a\nc')[0], 'a\nc');
  assert.equal(compile('a.c').exec('a\nc'), null);
});

test('拒绝会引入回溯爆炸的语法', () => {
  assert.throws(() => compile('(?=abc)'), RegexSyntaxError);
  assert.throws(() => compile('a(?!b)'), RegexSyntaxError);
  assert.throws(() => compile('(?<=a)b'), RegexSyntaxError);
  assert.throws(() => compile('(a)\\1'), RegexSyntaxError);
});

test('空的无限循环必须能终止（(a*)*、(a|)*、()*）', () => {
  for (const p of ['(a*)*', '(a*)+', '(a|)*', '(?:)*', '(())*']) {
    const re = compile(p);
    const t0 = ns();
    const m = re.exec('aaaa');
    assert.ok(msOf(t0, ns()) < 200, `${p} 必须迅速返回`);
    assert.ok(m !== null, `${p} 应该匹配`);
  }
});

test('ReDoS：V8 会烧穿的输入，katana 必须毫秒级返回', () => {
  const bombs = [
    ['(a+)+$', 'a'.repeat(48) + '!', null],
    ['(a|aa)+$', 'a'.repeat(40) + '!', null],
    ['^(a|a)*$', 'a'.repeat(48) + '!', null],
    ['^(\\w+\\s?)*$', 'word '.repeat(40) + '!', null],
    // 没锚定的 (a|a)*$ 在结尾能匹配空串 —— 正确结论是 "" @ 末尾，不是 null
    ['(a|a)*$', 'a'.repeat(48) + '!', ''],
  ];
  for (const [p, input, want] of bombs) {
    const re = compile(p);
    const t0 = ns();
    const m = re.exec(input);
    const took = msOf(t0, ns());
    if (want === null) assert.equal(m, null, `${p} 不该匹配`);
    else assert.equal(m[0], want, `${p} 的结果`);
    assert.ok(took < 250, `${p} 用了 ${took.toFixed(1)}ms，线性引擎不该这样`);
  }
});

test('线性伸缩：输入翻 4 倍，耗时不该翻 16 倍', () => {
  const re = compile('(a+)+$');
  const measure = (n) => {
    const input = 'a'.repeat(n) + '!';
    re.test(input);
    const t0 = ns();
    for (let i = 0; i < 20; i++) re.test(input);
    return msOf(t0, ns());
  };
  const small = measure(2000);
  const big = measure(8000);
  assert.ok(big < small * 12 + 5, `2000→${small.toFixed(1)}ms, 8000→${big.toFixed(1)}ms：不是线性`);
});

test('超长输入不会爆栈（10 万个字符、1 万个状态的程序）', () => {
  const re = compile('(?:ab|cd)+e');
  const input = 'ab'.repeat(50000);
  const t0 = ns();
  assert.equal(re.test(input), false);
  assert.ok(msOf(t0, ns()) < 4000);
});

test('findAll / matchAll 与原生 global 一致', () => {
  const text = 'a1 b22 c333 44';
  const mine = compile('\\d+');
  assert.deepEqual(
    mine.findAll(text).map((m) => [m[0], m.index]),
    [...text.matchAll(/\d+/g)].map((m) => [m[0], m.index]),
  );
  assert.deepEqual(
    [...compile('\\s').matchAll(text)].map((m) => m.index),
    [...text.matchAll(/\s/g)].map((m) => m.index),
  );
  // 空匹配也要推进，别死循环
  assert.equal(compile('').findAll('abc').length, 4);
});

test('首字符预筛与锚点优化不影响正确性', () => {
  const re = compile('needle');
  assert.equal(re.test('haystack without it'), false);
  assert.equal(re.test('something needle here'), true);
  assert.equal(compile('^abc').exec('zzz', 2), null);
  assert.equal(compile('^abc', 'm').exec('zz\nabc', 1)[0], 'abc');
});

test('与 V8 原生 RegExp 差分对拍（随机模式 × 随机输入）', () => {
  const { compared, failures } = fuzz(4000, 20260101);
  assert.ok(compared > 3000, `对拍样本太少：${compared}`);
  assert.deepEqual(failures, [], '存在语义不一致');
});

test('暴露的反汇编包含 MATCH 与 SPLIT，没有任何回溯跳转', () => {
  const d = compile('(a|b)*c').disasm();
  assert.match(d, /SPLIT/);
  assert.match(d, /MATCH/);
  assert.doesNotMatch(d, /BACKTRACK/);
});
