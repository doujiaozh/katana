# katana

> **刀。一刀斩断 ReDoS。**
>
> 一个从零手搓的正则引擎：Thompson NFA + Pike VM，零依赖，纯 ESM JavaScript。
> 它不回溯 —— 所以它不会在凌晨三点被几十个字符的输入拖进 ICU。

作者 [@doujiaozh](https://github.com/doujiaozh) ｜ 30 秒预告片 [`preview/katana-teaser.mp4`](preview/katana-teaser.mp4) ｜ 架构笔记 [`docs/ARCH.md`](docs/ARCH.md)

---

## 先看现场

```bash
$ node bin/katana.mjs test '(a+)+$' 'aaaaaaaaaaaaaaaaaaaaaaaaaaa!'
✖ 不匹配  784µs  29 步 / 108 个线程
```

29 个字符，推进 29 次，唤醒 108 个 NFA 线程，答案：**不匹配**。没有试探，没有穷举，一次扫描到底。

同一句话交给 V8 原生引擎：

```bash
$ node -e "/(a+)+$/.exec('a'.repeat(27)+'!')"
…两秒过去了，它还在算。
```

输入短一个字符，差别就是「一次扫描」和「40 亿次尝试」。

---

## 硬数据

`node bench/redos-arena.mjs`，实测于一台 Windows 7 老机器（i5 / 单线程），V8 单次匹配上限 2 秒，超时直接 terminate：

| 模式 | 输入 | V8 回溯引擎 | katana | 倍数 |
|:--|:--|:--|:--|:--|
| `(a+)+$` | 28 个 `a` + `!` | **超时 >2000ms** | 180µs | ∞ |
| `(a\|a)*$` | 28 个 `a` + `!` | **超时 >2000ms** | 127µs | ∞ |
| `(a\|aa)+$` | 28 个 `a` + `!` | 262ms | 170µs | **1543×** |
| `^(\w+\s?)*$` | `word `×5 + `!` | 65.3ms | 115µs | **567×** |
| `a+$` | 20000 个 `a` + `b` | 649ms | 12.0ms | 54× |
| `^(\w+@)+\w+$` | 28 字符 | 50µs | 123µs | **0.4×（我们更慢）** |

最后一行请留着。**这才是诚实的基准测试**：常规输入上 V8 是原生代码 + SIMD，我没打算跑赢它。我买的是「最坏情况的时间上界」。

输入每多一个 `a`，回溯引擎的搜索树就乘 2；katana 只是循环多转一圈：

| n | V8 回溯 | katana |
|--:|--:|--:|
| 8 | 0.08ms | 0.07ms |
| 12 | 0.69ms | 0.04ms |
| 16 | 49ms | 0.06ms |
| 20 | 179ms | 0.06ms |
| 24 | 3.1s | 0.07ms |
| 28 | 超时 | 0.08ms |

一个是指数，一个是水平线。**这就是整个项目的全部意义。**

常规吞吐（1MB 文本，找 `\d{4}-\d{2}-\d{2}`）：3.2 MB/s；换成首字符更挑的模式（`worker#777\b`）是 49 MB/s；一个根本不存在的字符串能跑到 12 GB/s（首字符一次都命中不了，直接 `indexOf` 跳过去）。

---

## 一分钟验货

```bash
git clone https://github.com/doujiaozh/katana.git
cd katana

node bin/katana.mjs exec '(?<user>\w+)@(?<host>\w+)' 'mail bob@example'   # 捕获组
node bin/katana.mjs disasm '(a|b)*c'         # 反汇编成 NFA 程序，看看里面有没有「回退」
node bin/katana.mjs scan '\d{4}-\d{2}-\d{2}' access.log   # 扫文件，输出命中行号
node bin/katana.mjs fuzz 60000               # 拿 6 万条随机模式和 V8 逐字节对拍
node bin/katana.mjs bench                    # ReDoS 竞技场，V8 会当场超时
node --test test/                            # 14 个测试，含线性复杂度断言
```

当库用：

```js
import { compile } from 'katana-regex';

const re = compile('(?<k>\\w+)=(?<v>\\d+)');
re.test('timeout=30');            // true
re.exec('timeout=30').groups;     // { k: 'timeout', v: '30' }
re.findAll('a=1 b=2');            // 所有命中，带 index
```

API 跟 `RegExp` 对齐（`test` / `exec` / `matchAll` / `findAll`），所以替换时只需要改一行 `new RegExp(p)` → `compile(p)`。

---

## 它凭什么不炸

四步，没有一步靠祈祷：

1. **解析成 AST。** 手写递归下降，`(?=...)`、`(?<=...)`、`\1` 这类会把复杂度拖回指数级的语法，**在编译期直接抛错**。宁可让你报错，也不给你埋一颗定时炸弹。
2. **编译成 Thompson NFA 程序。** 字符类是 `CHAR`，分支是 `SPLIT`，循环是 `SPLIT` + `JMP` 回边。指令集里**没有「回退到已经消费过的输入」这种能力**。
3. **Pike VM 一次扫描。** 所有 NFA 线程并行推进、按优先级排序入列、同一个 pc 在每个位置只保留最高优先级的那一个。活跃线程数 ≤ 程序长度，与输入长度无关。
4. **首字符预筛。** 编译期就算出「什么样的字符才可能让匹配开始」，用位图 / `indexOf` / 单字符类扫描直接跳过不合格的位置。

于是单次匹配的代价是：

```
O( 输入长度 × 程序长度 )
```

程序长度只跟**模式**有关。你喂多长的恶意输入都改不了这个上界 —— 这是可以在上线前算出来的，不是等告警。

细节、指令表、不变量证明思路写在 [`docs/ARCH.md`](docs/ARCH.md)。

---

## 语义：不是「另一种正则」

性能再好，语义不对就是废物。katana 的基线是 ECMA-262 的 leftmost-first：

- `/a|ab/` 匹配 `"ab"` 必须返回 `"a"`，不能返回 `"ab"`；
- `/a.*?/` 必须返回 `"a"`；
- 捕获组每一轮迭代要按规范清空（`/(?:(a)|(b))+/` 里第一个组必须是 `undefined`）；
- 空宽度无限循环（`(a*)*`、`(a|)*`）必须能停下。

验收方式不是「我觉得对」，是**差分模糊测试**：随机生成模式 × 随机输入，和 V8 原生 `RegExp` 的 `[0]`、`index`、捕获组、全局遍历结果逐字节比对。

```
✅ 对拍通过：52562 条随机用例与 V8 原生 RegExp 逐字节一致
   （跳过 959 条非法模式，6479 条空宽度懒惰循环属 V8 与 Perl/Python 的已知分歧）
```

那一行「已知分歧」是故意留着的，不藏。空宽度循环里套懒惰量词的场景，**V8 自己走偏了**：

| 模式 / 输入 | Perl / PCRE / Python `re` | V8 | katana |
|:--|:--|:--|:--|
| `(?:(?:\w)*?)*` / `"bb"` | `""` | `"bb"` | `""` |
| `(?:(?:b*\|c))?` / `"c"` | `""` | `"c"` | `""` |

我们跟 Perl/PCRE/Python 站一边。这类模式不会进对拍，但它进不进对拍不影响结论 —— 剩下 52562 条是真的没差别。

---

## 它不支持什么（先说清楚）

| 不支持 | 原因 |
|:--|:--|
| `(?=...)` `(?!...)` `(?<=...)` `(?<!...)` | 环视会让 NFA 线程数乘积级膨胀，线性保证直接作废 |
| 反向引用 `\1` `\k<name>` | 需要记忆整段捕获内容，理论上是 NP-hard，没有线性解 |
| `u` / `v` 修饰符 | 按 UTF-16 code unit 匹配（和 JS 非 `u` 模式一致），emoji 会被拆成两半 |
| 完整 Unicode 大小写折叠 | `i` 只折 ASCII 的 `A-Z` / `a-z` |

踩到上面任何一行，你会得到一个**明确的编译错误**，而不是一个能跑但在特定输入下爆炸的引擎。

---

## 性能真相

- 常规文本扫描 **3~50 MB/s**，V8 原生更快。没得洗，它是 C++ + 原生扫描例程，我是 JS。
- 但 katana 的耗时不随输入「形状」变化，V8 的耗时可以从 50µs 一步跨到 30 秒。
- 如果你要的是一亿行日志里的峰值吞吐，请用 V8 或者 Rust `regex`。如果你要的是「用户输入永远不能让我超时」，那就是这个仓库存在的理由。

Roadmap（欢迎来砍，见 [Issues](https://github.com/doujiaozh/katana/issues)）：
DFA 状态缓存 / 位图 SIMD 级 skip / 反向 memchr 后缀预筛 / 流式增量匹配 / `replace` 回调。

---

## 关于作者

13 岁，写这些东西不为交作业。

- GitHub：[@doujiaozh](https://github.com/doujiaozh)
- 这个仓库的每一行都是手搓的，没有一行是从别处粘过来的 —— `git log` 可以查。
- 视频/图文拆解会发在 B 站，搜索「doujiaozh」。

**正则引擎是所有后端都踩过的坑。大多数人选择「以后别写坏正则」，我选择把引擎换掉。**

## License

MIT © [doujiaozh](https://github.com/doujiaozh)
