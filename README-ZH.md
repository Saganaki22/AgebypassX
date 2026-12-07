# 🛡️ AgebypassX v2.5.2

[English](README.md) | **简体中文**

*最后更新：2026 年 12 月 7 日*

一个轻量级的 Tampermonkey 用户脚本，直接在浏览器中修改 X/Twitter 客户端的年龄与敏感媒体状态。

## 💜 支持后续开发

如果 AgebypassX 对你有帮助，请考虑支持让这一切持续运转的工作。通过以下任意方式捐款，都能让我继续维护这个项目：

- **Ko-fi：** https://ko-fi.com/drbaph
- **Stripe：** https://donate.stripe.com/14A14naG42SQbJo0gO6kg0h
- **加密货币：** 收款地址列在 GitHub 账户主页上： https://github.com/Saganaki22

衷心感谢大家。我们做这一切，是为了对抗审查。

## 2.5.2 更新内容：保险与更清晰的诊断

2.5.2 不会改变你在当前的 X 上能看到的任何东西。它堵上了"X 一旦改变数据投递方式，脚本就可能悄无声息地失效"的几种可能，并让两类静默的遗漏在控制台里可见。2.5.1 中能用的功能，工作方式完全不变。

- **第六个拦截层：`XMLHttpRequest.response`。** X 通过 `XMLHttpRequest` 发出 API 请求。以 `responseType: 'json'` 发出的请求由浏览器自行解析，既不经过 `JSON.parse`，也不经过 `Response.json`。这条路径现在已被钩住，新增的 `xhr` 门控计数器会显示某个版本是否用到了它。
- **遍历 `Map` 与 `Set` 的值。** 两个遍历器此前都把它们当作空对象，因为它们没有可枚举的键。现在，存放在其中的开关或帖子也能被找到。
- **`__INITIAL_STATE__` 访问器被页面代码替换后会被装回。** 该访问器是可配置的，因此页面代码可以覆盖它，而第一个钩子会悄无声息地失效。现在指示器的监视器会把它装回，并修补替换者所持有的内容。无法读取或无法替换的替换，会被报告一次。
- **每次遍历都有节点预算。** 完整修补在 200,000 个对象后截断，仅媒体清扫在 50,000 个后截断，不再无限制地运行。截断会计入新增的 `walks over budget` 控制台行，而不是被当作一次完整的修补。
- **相关键的名称跨加载保留。** 扫描器找到的候选名称会存入 `localStorage`（最新的 200 个），这样被重命名的开关在首次出现的那次加载之后很久也能被复查。只存储键名，从不存储值。

模拟浏览器测试集从 82 个增加到 **91 个**，全部通过。维护者在发布前于真机上检查了这一版本并确认其工作正常；该次会话没有记录任何计数器。新测试覆盖了什么、这项检查的局限，见[测试报告](TEST-RESULTS.md)。

## 2.5.1 更新内容：X 在时间线中扣留的引用帖

> 2.5.1 新增的能力与本脚本的其他部分在性质上不同，因此单独说明。它默认开启；关闭方式见下文。

### 它解决什么问题

当一条帖子**引用**了另一条帖子，而被引用的作者被 X 标记为敏感内容时，X 根本不会在时间线里下发被引用的那条帖子。本应显示引用卡片的位置，数据里只有一个空的 `quoted_status_result`（或一块墓碑），X 自己的卡片显示"This post is unavailable."。但直接打开被引用帖的链接仍然正常：永久链接照常返回：所以这条帖子是存在的，你的账户也看得到。X 只是在你主动点开之前，不在时间线里给你。

用户此前的绕法是逐条点进引用帖再返回，让 X 自己的缓存把卡片填上。2.5.0 的各项机制在这里帮不上忙，任何被动修补都帮不上：**数据里没有任何可以"去掉标签"的东西。** 这份数据必须去取。

### 为什么单独说明

AgebypassX 的其他一切都是被动的：只修改 X 已经发来的数据，从不主动发起请求。解析器是**主动的**：它用你已登录的会话去问 X 的 API 要那条缺失的帖子。这是性质上的改变：它会消耗你账户的请求额度，是最容易受 X 改 API 影响的部分，也不是每个用户都该在不知情的情况下被默认开启。所以有了这段说明、可随时关闭，并列出下面的限制。

### 它做什么

1. **检测**每一条被扣留的引用：空结果、null、字段缺失或墓碑：并记住它属于哪条父帖。提示会立刻被替换成中性的"Loading…"，卡片在解析期间不会显示成坏掉的样子。
2. **从页面本身学习请求。** X 当前版本通过 `XMLHttpRequest` 发出 GraphQL 请求。解析器监视页面自己的调用，记录它需要的两个查询的确切形态：`TweetResultByRestId` 与 `TweetDetail`：包括 X 会轮换的查询 ID 与特性集合，以及授权标头。没有任何一项是写死的。
3. **重放该请求**，只替换帖子 ID，把结果交给常规修补器（这样取回的帖子上的任何插屏或模糊都会像别处一样被清除），然后在提示所在位置**渲染卡片**。若第一个查询返回为空，就回退到 `TweetDetail`：也就是你点进去时 X 自己发出的请求：正是它把"被扣留"和"已删除"区分开来。
4. **跨刷新记住结果**（一天，最多 150 条，只保存卡片渲染所需的字段），这样刷新不会全部重新请求；当 X 在应用内导航时重建时间线，卡片也能直接放回去。

卡片刻意做成与 X 自己的一模一样，因为目标是让你分辨不出来：

- **头部**：头像、带认证徽章的粗体名字，以及单独一行的 `@ handle · 日期`。头像、名字和 handle 跳转到作者主页；周围的空白区域打开帖子。名字悬停时加下划线；handle 保持朴素。
- **正文**：`#话题`、`@提及` 和 URL 都是真实链接，按 X 自己的实体区间定位，因此话题前面有 emoji 也不会错位。点击正文本身打开帖子。
- **视频**：X 的播放器而非浏览器的：海报上一个居中的播放键，然后是进度条、播放/暂停、`已播 / 总长`、静音及悬停弹出的音量条、在齿轮下方打开的设置菜单（播放速度、该视频自己的画质选项、帖子允许时的下载）、画中画和全屏。播放前不加载任何东西，所以时间线上没有缓冲转圈。
- **原创作者浮层**：对于转自他人的视频，未悬停时播放器在一个深色方框里同时显示播放时间和原创作者，与 X 完全一致；悬停时该小块升到控制条上方，只有鼠标在它上面时才显示底色。播放前它就已经在那里，没有计时。
- **GIF**：静音循环播放，带 X 的浮层：播放/暂停、**GIF** 标签，以及原创作者的头像、名字和徽章。

### 节制与安全

- 最多 **3 个请求同时进行**，间隔 **200 毫秒**，每页上限 **60 个**。收到 `429` 后解析器在本页剩余时间内停止，仍在等待的内容会还原为 X 自己的文字，而不是停在"Loading…"。
- 唯一被存储的是**非机密的构建细节**（查询 ID、特性集合，以及裁剪后的帖子数据）。授权标头和 Cookie 从不写入存储；它们在每次加载时从 X 自己的流量中重新学习。
- 已删除的帖子、被封禁的账户和受保护的帖子，X 都返回为空。它们计入**不可用**，而不是失败：这些不是脚本能、也不该显示的东西。
- **关闭**：`localStorage['nox-experimental-quotes'] = '0'`。此后控制台启动行末尾不再带有 `experimental quotes: on`。

### 限制

- 它是**DOM 浮层**。不向 X 自己的存储注入任何东西；X 对这些卡片一无所知，时间线重建时由缓存重新渲染。
- 它依赖 **X 页面恰好发出的请求**。冷加载时间线时 X 不会调用 `TweetResultByRestId`，因此解析器使用早先某次加载学到的形态；若 X 轮换了查询 ID，过期形态会在第一个 `4xx` 时被丢弃，并从下一次真实调用中重新学习。
- 它不会绕过永久链接也看不到的东西。如果 X 不把某条帖子提供给你的账户，卡片就保持"This post is unavailable."：这是正确的。
## 2.5.0 更新内容

本次版本从修补功能开关转向**按内容修补媒体**，并在 X 当前版本上完成了真机验证。同时新增了页面内的诊断面板。

### 无需点击 View，媒体直接打开

X 现在不再依赖旧版本所针对的功能开关，而是对单条帖子进行标记。AgebypassX 2.5.0 会在前端渲染之前修补这些按帖子划分的数据：

- 只要响应中已包含可用的 X 媒体，就移除**年龄验证插屏**（`blurred_image_interstitial`，即带有 **Show** 按钮的"Age-restricted adult content"拦截页）。
- 通过把账户偏好 `display_sensitive_media` 设为 true、把帖子的 `legacy.possibly_sensitive` 设为 false，来清除**敏感内容模糊遮罩**（即带有 **View** 按钮的"The following media includes potentially sensitive content"提示）。

以上两者在时间线内嵌视图、图片查看器（`/photo/N` 永久链接）以及通过应用内导航加载的内容上均生效：无需刷新。当 X 确实未下发媒体本身时，提示会保留；用户账户上单独的主页警告也会被刻意保留、不做处理。

### 诊断面板

点击状态指示点即可打开页面内诊断面板；**Escape** 或右上角的 ✕ 可收起面板。完整的计数器也会输出到控制台，现在新增了 `media warnings removed` 和 `content blur cleared`。（自 2.5.1 起，该面板实时自动更新；见下文**工作原理**中的[**诊断**](#诊断)。）

### 2026 年 12 月 1 日真机验证

在 X 当前版本上，并通过网络层抓包确认了服务器实际下发的数据：

| 场景 | 结果 |
| --- | --- |
| `/photo/N` 永久链接，冷加载 | 图片直接可见；无 **Show**、无 **View** |
| 帖子内嵌显示 | 媒体直接渲染；无模糊遮罩 |
| 应用内导航进入主页时间线 | 流式加载的 4 条帖子全部无遮罩；无需刷新 |
| 多账号、多地区验证 | 已验证 |

服务器在下发完整媒体 URL（标记为 `Available`）的同时，附带了一个 `AgeVerificationPrompt` 插屏：内容只是被"标记"而非被"扣留"：这正是本次版本所处理的情况。模拟浏览器测试集从 29 个增加到 **50 个**，全部通过。关于早期版本的测试环境与局限性，请参阅[测试报告](TEST-RESULTS.md)。

## 关于维护的说明

这个项目的维护正变得越来越困难。X 并未公开它如何决定限制内容，而这一决定也不再是单一的功能开关。根据我们的观察，我们怀疑以下因素的组合会影响它：

- **地缘政治**：请求来自哪个国家/地区。
- **账户年龄估算**：X 认为该账户或其持有人年龄有多大。X 也可以通过其他信号来估算年龄，包括账户上的电子邮件地址和电话号码。
- **IP 地址**：网络来源与信誉。
- **Cookie**：会话与追踪状态。

由于这些都没有任何文档，X 的每一个版本都可能改变整个局面，每次修复都必须针对真实流量重新验证。诊断面板和计数器的存在，就是为了在出现问题时，让反馈报告能够精准定位是哪条路径停止了工作。


---

AgebypassX v2.5.2 使用一套**多层状态拦截系统**，覆盖：

- `window.__INITIAL_STATE__`
- `Object.assign`
- `JSON.parse`
- `Response.prototype.json`
- TanStack 页面水合引用（`window.$R.tsr`）
- 浏览器自行解析的 `XMLHttpRequest` 响应（`responseType: 'json'`）

在上述每一条路径上，它都会应用两类修补：下文所述的旧版**功能开关**写入，以及在当前版本中承担主要工作的**按内容媒体**写入。

脚本完全在你的浏览器内部运行。它不会向外部服务器发送数据，不包含分析或追踪代码，也不会直接修改你的 X/Twitter 账户。引用帖解析器是"从不主动请求"的唯一例外：它以你当前已登录的会话调用 X 自己的 API，仅此而已。

> **注意：** 当前版本**不**使用 webpack chunk 拦截。现代版 AgebypassX 的工作方式是在 X 前端消费之前，拦截并修补应用状态和已解析的响应数据。

---

## 安装

### 推荐步骤

1. 安装 **Tampermonkey** 或其他兼容的用户脚本管理器。
2. 安装 **AgebypassX** 用户脚本。
3. 打开或重新加载 **X/Twitter**。
4. 右上角应出现一个小的**绿色状态指示点**。

脚本运行时机为：

```text
document-start
```

以便尽早安装钩子。

---

## 隐私

AgebypassX 被设计为完全在本地运行。

脚本：

- **不会**向任何地方发送浏览数据。
- **不会**访问外部 API 或服务器。
- **不**包含分析代码。
- **不**包含广告。
- **不**包含遥测或追踪。
- **不会**直接修改你的 X/Twitter 账户。
- **不会**修改身份验证 Cookie。
- 在 `localStorage` 中保存三样东西：指示器的显示偏好、引用帖解析器的非机密请求形态与裁剪后的帖子数据，以及（自 2.5.2 起）候选相关键的名称。除此之外不保存任何内容，授权标头和 Cookie 从不写入。

一切都通过用户脚本在浏览器内部完成。

完整源代码可供查阅。

---

## 工作原理

现代 X/Twitter 页面通过多条不同的状态与响应路径接收应用配置和功能信息。

AgebypassX 钩住这些路径，并在前端使用之前修补选定的客户端值。

<details>
<summary>展开：修补、拦截层、诊断、指示器、故障排除与测试</summary>

### 目标功能开关

旧版机制会监视：

```js
rweb_age_assurance_flow_enabled
age_verification_gate_enabled
sensitive_tweet_warnings_enabled
sensitive_media_settings_enabled
grok_settings_age_restriction_enabled
rweb_mvr_blurred_media_interstitial_enabled
```

期望的值为：

```js
{
    rweb_age_assurance_flow_enabled: false,
    age_verification_gate_enabled: false,
    sensitive_tweet_warnings_enabled: false,
    sensitive_media_settings_enabled: true,
    grok_settings_age_restriction_enabled: false,
    rweb_mvr_blurred_media_interstitial_enabled: false
}
```

AgebypassX 支持多种功能状态形态。

直接属性：

```js
{
    sensitive_media_settings_enabled: true
}
```

包装值：

```js
{
    sensitive_media_settings_enabled: {
        value: true
    }
}
```

GraphQL 风格的功能条目：

```js
{
    feature: "sensitive_media_settings_enabled",
    enabled: true
}
```

修补器使用迭代式深度优先遍历和按次修补的 `WeakSet` 来搜索相关状态对象。深层状态不会消耗 JavaScript 调用栈，循环引用在每次修补中只会被访问一次。完整修补没有嵌套深度上限；每次遍历改由节点预算约束（见性能）。

> **在 X 当前版本（2026 年 12 月）上，这六个开关中有五个已完全不再出现**：只有 `sensitive_media_settings_enabled` 仍然可见。它们被保留在脚本中以兼容旧版本和实验组，但真正在当下解锁媒体的，是下文的按内容修补。

### 按内容修补媒体

X 当前版本不再依赖那些开关，而是对单条帖子进行标记。AgebypassX 2.5.2 直接修补这些数据。

年龄验证拦截页（**Show** 按钮）：

```js
media_visibility_results: {
    blurred_image_interstitial: { interstitial_action: "AgeVerificationPrompt" }
}
```

只要帖子中的每一个媒体条目都具有可用的 X CDN URL，它就会从帖子包装对象和媒体条目中被移除。

一键敏感内容模糊遮罩（**View** 按钮）。两个显示标志会被翻转，并与功能开关一样保持类型不变：

```text
display_sensitive_media : "false"  →  "true"     （账户偏好）
legacy.possibly_sensitive : true   →  false      （按帖子）
```

两者都只是显示标志：服务器本来就已经下发了标记为 `Available` 的媒体 URL。这里有两处刻意的限制。若 X 确实未下发某帖子的媒体，该帖子会保留提示，从而不会渲染出残缺的内容。而 `possibly_sensitive` 只在帖子的 `legacy` 对象上被修改： **用户**对象上的同一个键驱动的是单独的"Caution: this profile may include sensitive content"主页警告，它会被原样保留。

---

## 类型保持的功能写入

X 可能使用不同的类型来表示功能开关的值。

例如，一个值可能表现为：

```js
true
```

或：

```js
"true"
```

偶尔也可能是：

```js
1
```

AgebypassX v2.5.2 在应用期望的布尔状态时，会保持原有表示形式不变。

示例：

```text
boolean → boolean
string  → "true" / "false"
number  → 1 / 0
```

这避免了破坏那些对原始值类型进行严格比较的前端代码。

---

## 校验写入

功能写入会经过校验，而不是假定赋值已经成功。

目标功能的修改使用校验写入流程：

```text
读取当前值
         ↓
确定类型正确的期望值
         ↓
尝试赋值
         ↓
回读该值
         ↓
确认新值确实生效
```

这能捕获诸如以下的情况：

- 被冻结的对象。
- 不可写的属性。
- 会抛出异常的 setter。
- 接受值却静默丢弃的 setter。
- 意外的应用状态行为。

成功的写入与失败的写入会在诊断中分别记录。

---

## 生日处理

AgebypassX 还会将兼容的客户端 `birthdate` 对象修补为一个成年日期：

```js
{
    year: 1990,
    month: 1,
    day: 1
}
```

生日写入会：

- 保持类型不变。
- 赋值后进行校验。
- 在诊断中独立计数。

原有的数值保持为数值：

```text
1995 → 1990
```

原有的字符串保持为字符串：

```text
"1995" → "1990"
```

缺失的生日字段会用数值补齐。

---

## 拦截层

### 1. `__INITIAL_STATE__`

AgebypassX 在以下属性上安装访问器：

```js
window.__INITIAL_STATE__
```

当 X 赋值其初始应用状态时，该对象会在前端消费之前被修补。

### 延迟注入保护

尽管脚本在 `document-start` 运行，用户脚本的注入时机偶尔仍会有偏差。

因此 AgebypassX 会检查：

```js
window.__INITIAL_STATE__
```

在安装钩子之前是否已经存在。

如果发现了已有的状态对象：

1. 保留其当前值。
2. 修补已有对象。
3. 使用保留的值安装访问器。

这避免了用 `undefined` 替换已经填充的应用状态。

如果读取已有的 `__INITIAL_STATE__` 属性本身就会抛出异常，AgebypassX **不会替换它**。

相反，钩子 1 保持原样，其余拦截层继续工作。

### 被替换的访问器

已安装的访问器是可配置的，因此页面代码仍然可以用 `Object.defineProperty` 或 `delete` 来替换或删除它。普通赋值做不到：它会经过 setter。

自 2.5.2 起，指示器的监视器会在它每次不频繁的回调中重新检查该属性。如果访问器不见了，就把当前值当作状态，按上面的方式修补，并把访问器装回。值无法读取的替换会被原样保留；永远无法被替换的属性会结束本次页面加载中的重新检查。两者都只在控制台中报告一次，分别是 `State re-capture failed` 或 `State accessor re-install failed`。

---

### 2. `Object.assign`

部分应用状态是在初始页面加载之后动态创建或更新的。

AgebypassX 包装：

```js
Object.assign
```

并检查包含如下结构的状态型目标对象：

```text
featureSwitch
entities
users
```

相关对象会在原生赋值完成之后被修补。类实例、数组、自定义原型、空原型对象以及来自其他 realm 的对象均受支持；钩子不会将状态限制为普通对象。

---

### 3. `JSON.parse`

部分应用状态由 JSON 字符串创建。

AgebypassX 包装：

```js
JSON.parse
```

在遍历已解析的对象之前，先用单个正则表达式门控检查原始 JSON 文本。

门控会查找：

- 已知的目标功能名称。
- `birthdate`
- `featureSwitch`
- 媒体警告与内容模糊字段。

如果没有任何相关内容存在，对象会直接返回，不进行深度遍历。

---

### 4. `Response.prototype.json`

现代 X 代码经常使用：

```js
fetch(...)
```

随后：

```js
response.json()
```

浏览器原生的 `Response.json()` 解析可以绕过被覆写的页面级 `JSON.parse`。

因此 AgebypassX 还包装了：

```js
Response.prototype.json
```

返回的对象会在完整修补器运行之前，先经过一次轻量的结构扫描。

当前的结构预扫描深度为：

```text
5
```

只有在检测到可能相关的状态时才会进行完整修补，包括 `feature` 中出现已知开关名称、且 `enabled` 中出现其值的 GraphQL 条目。`constructor` 和 `toString` 等原型名称不会被当作已知开关。

深度五的限制仅适用于结构预扫描。若某响应唯一的相关标记位于更深处，它仍可能被跳过。一旦门控匹配，完整修补没有深度上限。同一套预扫描也用于 `XMLHttpRequest` 响应（第 6 层）。

---

### 5. TanStack 页面水合引用

直接打开帖子链接时，X 的页面脚本会把 API 结果存入 Seroval 的 `tsr` 引用表，包括首次绘制之后送达的分块。

AgebypassX 监视：

```js
window.$R.tsr
```

并在路由器或数据流读到结果之前修补其中的媒体字段。在 2026 年 12 月的 X 版本上，这条路径并未被使用，但为了兼容使用它的版本，脚本保留了此支持。

### 6. `XMLHttpRequest.response`

X 通过 `XMLHttpRequest` 发出 GraphQL 请求。以 `responseType: 'json'` 发出的请求由浏览器自行解析：得到的对象既不经过页面的 `JSON.parse`，也不经过 `Response.json`。

因此 AgebypassX 钩住了 `XMLHttpRequest.prototype` 上的 `response` getter。通过它读到的对象，其门控方式与第 4 层完全相同：先做深度为五的结构预扫描，然后进行完整修补，或对 X API 的 URL 做仅媒体清扫。文本响应原样放行。

在 2026 年 12 月的 X 版本上，每个载荷都经由 `JSON.parse` 到达，因此这一层在该版本上并未被使用。它的 `xhr` 门控计数器会显示某个版本是否用到了它。

---

## 性能

AgebypassX 的设计目标是避免盲目扫描 X 创建的一切。

2.5.2 版本保留了 2.4.1 引入的迭代式遍历。它的遍历器还会进入 `Map` 与 `Set` 的值：它们没有可枚举的键，此前被当作空对象。尚未测量到真实环境下的速度提升。钩子计数器显示的是修补被尝试的次数，而不是它消耗了多少 CPU 时间。

### 原始 JSON 门控

在遍历通过 `JSON.parse` 返回的数据之前，脚本会执行一次正则搜索，查找：

- 目标功能名称。
- `birthdate`
- `featureSwitch`
- 媒体警告与内容模糊字段。

若均不存在，则不进行完整修补。

### Fetch 响应门控

通过 `Response.json()` 或 `XMLHttpRequest.response` 返回的对象，会在完整修补器运行之前先进行一次深度受限的结构扫描。

### 节点预算

每次遍历都受访问对象数量的约束，每个对象计为一个节点：

```text
200,000   完整修补
 50,000   仅媒体清扫
```

超出预算的载荷会被保留为部分未修补的状态，而不是让它占住主线程。截断按次计入控制台行 `walks over budget`，并且不会让指示器变红。如果在正常浏览时 `full` 持续上升，说明有内容被留在未修补状态，应当调高预算。

### 事件驱动架构

AgebypassX **不**使用：

- 持续轮询。
- 滚动监听器。
- 重复修补的定时器。
- 逐条处理帖子的循环。
- Webpack 模块重写。

修补只会在某条被钩住的数据路径被触发时发生。

---

## SPA 导航支持

X 是一个单页应用（SPA）。

应用的很大一部分可以在不进行传统页面重载的情况下发生变化。

AgebypassX 为每次修补操作创建一个新的：

```js
WeakSet
```

这在一次遍历期间提供了循环保护，同时仍允许在 X 重新填充或修改某个状态对象之后再次对其进行修补。

---

## 原生函数兼容性

AgebypassX 包装了若干原生 JavaScript 函数。

为减少兼容性问题，替代函数会保留原函数的：

```text
.name
.length
```

例如：

```js
JSON.parse.name
```

仍然表现为：

```text
parse
```

而：

```js
Object.assign.name
```

仍然表现为：

```text
assign
```

AgebypassX 刻意没有加入更激进的反检测或 `Function.prototype.toString` 伪装。

目前没有证据表明当前功能需要这些，避免不必要的拦截可以让实现更简单、更易维护。

---

## 状态指示器

AgebypassX 会在右上角显示一个小的状态指示器。

### 绿色指示点

**ACTIVE（运行中）**

当前的拦截与遍历系统在运行，且未检测到遍历/钩子错误。

之后一次成功的门控修补可以在瞬时错误之后把指示器恢复为绿色。

### 红色指示点

**ERROR（错误）**

某个钩子安装或对象遍历操作遇到了错误。

请在浏览器控制台中查看以下列内容开头的消息：

```text
[Nox]
```

### 重要

指示点反映的是**钩子/遍历健康状况**。

单个功能写入失败或未生效，会在诊断中单独跟踪，不会自动让指示点变红。

这一区分让脚本能够报告：

```text
钩子正常运行
```

同时单独显示：

```text
某个功能写入失败
```

---

## 诊断

点击绿色或红色指示点即可打开诊断面板。它显示在当前 X 上解释"为什么没加载"的那些数字，并且**打开期间自动更新**：没有 Refresh 按钮，因为不需要。同样的计数器以及更多细节会输出到浏览器控制台。

面板显示本次页面加载的：

```text
状态                 Active，或 Error 及其次数
已移除的媒体警告      从帖子上去掉的年龄验证插屏
已清除的内容模糊      去掉的敏感内容模糊
引用帖                N 看到 · N 显示 · N 不可用 · N 失败   （2.5.1）
最近错误              最近一次真实失败，或 None
```

**"不可用"不是失败。** 对已删除的帖子、被封禁的账户或受保护的帖子，X 什么都不返回；它们计入不可用，卡片正确地保留 X 自己的"This post is unavailable."。**"失败"**只留给被拒绝或返回损坏的请求：限流、`4xx`、非 JSON 的响应体：只有这些才会设置**最近错误**。

有最近错误时，它以**代码块**完整显示，横向滚动而不是溢出。**点击即可复制**确切文本，这样 bug 报告能准确粘贴发生了什么。

控制台额外输出：

```text
门控命中计数器
超出节点预算而截断的遍历
功能开关 发现 / 修改 / 失败
生日统计
已移除的媒体警告
已清除的内容模糊
实验性引用帖计数器与最近错误
潜在的 相关/未知 键
近期错误
```

### 媒体计数器

两个计数器跟踪按内容修补：

```text
media warnings removed
```

因响应中存在可用的 X 媒体而被移除的年龄验证插屏和逐媒体警告数量。

```text
content blur cleared
```

分为 `possiblySensitive`（被清除 `legacy.possibly_sensitive` 的帖子数）和 `displaySetting`（`display_sensitive_media` 偏好被打开的次数）。在当前版本上，这两个数字最为关键：如果媒体仍被模糊遮罩，请检查它们是否在变化。

### 门控计数器

AgebypassX 跟踪相关修补尝试分别来自：

```text
state
assign
parse
json
xhr
```

它们分别对应：

```text
__INITIAL_STATE__
Object.assign
JSON.parse
Response.json
XMLHttpRequest.response
```

这有助于识别当前的 X 前端实际在使用哪些拦截路径。

---

## 功能诊断

每个已知的目标开关都跟踪三个计数器。

### `found`

该功能被遇到的次数。

### `changed`

其值需要修改、且新值在赋值后被成功校验的次数。

### `writeFailed`

该功能无法被完整处理或写入的次数。

这可能包括：

- 读取属性时抛出异常。
- 赋值失败。
- 不可写的属性。
- 回读不一致。
- 丢弃所请求值的 setter。

### 如何解读计数器

```text
found > 0
changed > 0
writeFailed = 0
```

表示：

```text
运行正常。
```

---

```text
found > 0
changed = 0
writeFailed = 0
```

表示：

```text
该开关已被找到，但本来就已是期望值。
```

---

```text
found > 0
writeFailed > 0
```

表示：

```text
该开关存在，但有一次或多次处理/写入尝试未能成功完成。
```

---

```text
found = 0
```

表示：

```text
本次会话中未遇到该开关。
```

这是一个**警告信号，而非已被移除的证据**。

可能的解释包括：

- X 重命名了该功能。
- 该功能因地区而异。
- 该账户不在相关实验组内。
- 包含该功能的接口从未被加载。
- X 移除了该功能。
- X 把配置移到了别处。

---

## 生日诊断

生日处理有自己的一组计数器：

```text
seen
changed
failed
```

### `seen`

遇到的兼容生日对象数量。

### `changed`

成功修改并校验的单个生日字段数量。

### `failed`

抛出异常或未通过回读校验的单个生日字段写入数量。

---

## 相关开关发现

AgebypassX 还包含一个轻量的诊断扫描器，用于查找可能相关、且包含以下术语的键：

```text
age
birth
minor
sensitive
blur
restrict
verif
interstitial
```

潜在的匹配项每次会话只记录一次。

自 2.5.2 起，它们的名称还会跨加载保存在 `localStorage['nox-related-keys-v1']` 中（最新的 200 个），这样被重命名的开关在首次出现的那次加载之后很久也能被复查。只存储键名，从不存储控制台打印的值样本。

这些键会显示为：

```text
related keys (kept across loads; NOT verified flags)
```

### 局限性

这**不是**一个完整的自动功能重命名检测器。

扫描器只在遍历已经通过 AgebypassX 某个已知门控到达的状态时运行。

如果 X 同时重命名了某个功能及其周边结构，扫描器可能永远不会遇到它。

在排查前端可能的变化时，`found = 0` 计数器仍然是一个重要信号。

---

## 诊断示例

点击状态指示点并打开 DevTools。

你可能会看到类似如下的内容：

```text
[Nox] diagnostics v2.5.2

status: ACTIVE | total errors: 0

gate hits:
{
    state: 1,
    assign: 4,
    parse: 2,
    json: 7,
    xhr: 0
}

walks over budget:
{
    media: 0,
    full: 0
}

flags found:
{
    rweb_age_assurance_flow_enabled: 2,
    age_verification_gate_enabled: 0,
    sensitive_tweet_warnings_enabled: 3,
    sensitive_media_settings_enabled: 3,
    grok_settings_age_restriction_enabled: 1,
    rweb_mvr_blurred_media_interstitial_enabled: 0
}

flags changed:
{
    ...
}

flag process/write failures:
{
    ...
}

birthdate:
{
    seen: 2,
    changed: 3,
    failed: 0
}

media warnings removed: 35

content blur cleared:
{
    possiblySensitive: 25,
    displaySetting: 2
}
```

实际数值取决于：

- 账户配置。
- 地区。
- 实验分组。
- 访问了哪些 X 页面。
- 加载了哪些 API 响应。

---

## 指示器快捷键

按下：

```text
Alt + .
```

可显示或隐藏指示器。

该偏好使用以下方式在本地存储：

```js
localStorage
```

并在页面重载之后保持。

没有任何外部服务器会收到此设置。

---

## 🛡️ 防御性指示器挂载

由于用户脚本运行于：

```text
document-start
```

执行开始时页面 DOM 可能尚不存在。

钩子会立即安装。指示器会等待 `document.body`，把指示点挂载到 body 内部，并在 head 可用时把样式表放入其中。

一个 `MutationObserver` 会监视 document、root、head 和 body 的直接子节点。它会在页面更新过程中恢复被移除的指示点或样式表，并重新挂载到被替换的容器上。它不会观察时间线中的每一个后代节点变化，也不需要轮询定时器。同一次回调还会重新检查 `__INITIAL_STATE__` 访问器，并在页面代码替换了它时将其装回。

---

## 故障排除

### 没有出现指示器

请尝试：

- 按下 **Alt + .**，以防指示器此前被隐藏。
- 确认 Tampermonkey 已启用。
- 确认 AgebypassX 已启用。
- 确认脚本有权在以下地址运行：

```text
https://x.com/*
https://twitter.com/*
```

- 重新加载页面。

---

### 控制台中没有 `[Nox]` 消息

打开 DevTools：

```text
F12 → Console
```

搜索：

```text
[Nox]
```

你通常应先看到一行 `[Nox] v2.5.2 loaded`，随后是一行指向指示点以查看诊断的 `[Nox] ready`。在引用帖解析器开启时，第二行末尾还带有 `experimental quotes: on`。

如果完全没有 AgebypassX 的消息，说明用户脚本可能没有执行。

请检查用户脚本管理器和站点权限。

---

### 红色指示器

红色指示器意味着钩子/遍历系统遇到了错误。

可能的控制台消息包括：

```text
[Nox] Existing state capture failed
[Nox] __INITIAL_STATE__ hook failed
[Nox] State patch failed
[Nox] Object.assign patch failed
[Nox] JSON.parse patch failed
[Nox] Response.json hook failed
[Nox] XMLHttpRequest.response patch failed
[Nox] XMLHttpRequest hook failed
[Nox] State re-capture failed
[Nox] State accessor re-install failed
[Nox] walk failed
```

点击指示点可输出完整的近期错误诊断。

提交 bug 报告时请附上相关消息。

---

### 指示器为绿色但行为没有变化

绿色指示器**并不**保证每个目标开关仍然存在，也不保证 X 仍然依赖客户端执行限制。

在控制台中，`data observed` 用于区分"钩子健康"和"脚本在本次加载中实际看到的数据"。`initialStateObject` 在脚本收到初始状态对象后变为 true。`knownFlags` 在脚本通过任一钩子遇到已知开关后变为 true。这些字段描述的是本次会话中的观察结果，无法识别 X 的构建版本，也无法确定账户的资格。

点击指示点并检查：

```text
media warnings removed
content blur cleared
flags found
flags changed
flag process/write failures
birthdate
gate hits
walks over budget
```

其中两项能直接解释"部分失效"。`walks over budget` 下的 `full` 上升，意味着大载荷中的部分内容被留在未修补状态。而如果 `gate hits` 下的 `xhr` 上升、同时 `parse` 下降，说明 X 已把 API 请求改为 `responseType: 'json'`；第六层会覆盖这些请求，媒体计数器应当继续变化。

X 可能已经：

- 重命名了某个功能开关。
- 更改了其响应格式。
- 把配置移到了其他状态路径。
- 按地区限制了某个功能。
- 添加或更改了实验分组。
- 增加了服务端限制。
- 更改了前端消费功能状态的方式。
- 通过其他信号估算了你的年龄，包括账户上的电子邮件地址和电话号码。

诊断计数器的设计目的，就是让这些情况更容易被识别。最后一项由 X 根据账户自身的资料在其服务器一侧决定，浏览器中的任何改动都无法改变它。

---

## 浏览器兼容性

AgebypassX 主要在基于 Chromium 的浏览器中测试。

例如：

- Google Chrome
- Chromium
- Microsoft Edge
- Brave

兼容 Tampermonkey 和 Violentmonkey 的环境通常都可以工作，但不同浏览器之间的用户脚本管理器行为可能有所差异。

脚本会安全地保护其对以下对象的使用：

```js
GM_info
```

并在其不可用时回退到硬编码的脚本版本号。

---

## 模拟浏览器测试

开发需要 `package.json` 支持的大版本范围内、Node.js 20.19+、22.13+ 或 24+。

```sh
npm ci --ignore-scripts
npm run check
npm test
```

测试集在隔离的 jsdom 窗口中执行完整的用户脚本，并测试其公开钩子、DOM 以及点击即输出的诊断信息。由于 jsdom 不实现 fetch，每个窗口使用一个继承自 Node 原生 `Response` 的子类来提供真实的 JSON 解析和请求体消费行为。

覆盖范围包括 20,000 层状态、循环引用、共享引用、带类型的开关和生日写入、自定义原型目标、会抛出异常/被冻结的对象、解析错误、响应中的功能数组、状态恢复、document-start、指示器/样式恢复、容器替换以及可见性快捷键。时间线模拟验证了 1,000 次嵌套 DOM 插入不会触发指示器观察器。按内容修补的覆盖范围包括时间线、直接帖子与 TanStack 水合载荷、`/photo/N` 永久链接形态、`display_sensitive_media` 与 `possibly_sensitive` 的所有类型形式、媒体被扣留时的保护、用户对象排除规则，以及诊断面板。

2.5.1 版本（82 个测试）加入了引用帖解析器：通过 `XMLHttpRequest` 与 `fetch` 学习两个请求、只替换 ID 重放、`TweetDetail` 回退、`429` 停止、不重复请求保护、跨刷新缓存、文章已在 DOM 中而卡片尚未绘制的竞态、应用内导航后的重建、墓碑形态，以及"不可用而非失败"的区分。卡片本身覆盖了头部链接、拉伸的帖子链接、按码位定位的实体链接、认证徽章、X 风格播放器（控件、含该视频自身画质的设置菜单、原创作者浮层及其悬停状态）以及 GIF 浮层。

2.5.2 版本（91 个测试）新增了以下覆盖：第六层（浏览器已解析的对象、文本响应，以及仅对 X API URL 生效的仅媒体清扫）、`Map` 与 `Set` 的值、两种节点预算、`__INITIAL_STATE__` 访问器被替换、删除、无法读取和不可配置的情况，以及存储被阻止时相关键名称仍跨加载保留。

这些测试无法证明与真实 X 的兼容性、视觉渲染、用户脚本管理器的注入行为，也无法证明在真实时间线上的任何性能提升。用户脚本本身没有任何 npm/运行时依赖；jsdom 仅用于开发测试。

---

## 调试

打开 DevTools 并过滤：

```text
[Nox]
```

### 脚本启动

```text
[Nox] v2.5.2 loaded
```

用户脚本已开始执行。钩子安装代码执行完毕后会跟一行 `[Nox] ready`；在引用帖解析器开启时，它末尾带有 `experimental quotes: on`。

### 错误

错误使用类似如下的消息：

```text
[Nox] JSON.parse patch failed
```

诊断最多保留最近的：

```text
20
```

条错误。

控制台警告输出有速率限制，以避免刷屏。

</details>

---

## 报告问题

欢迎提交 bug 报告。

请打开一个 issue 并填写表单：

https://github.com/Saganaki22/AgebypassX/issues

表单会询问你的浏览器与用户脚本管理器、AgebypassX 版本、状态指示器，以及控制台中的诊断信息（点击指示点即可打印），还有对发生情况的描述和复现该问题所需的步骤。

在公开发布之前，请从截图或控制台输出中移除个人信息。

---

## 源代码

AgebypassX 是开源的。

代码仓库：

https://github.com/Saganaki22/AgebypassX

完整的用户脚本可以在安装前查阅。

---

## 许可证

AgebypassX 采用 **MIT 许可证** 授权。

你可以在许可证条款的约束下自由地查阅、修改、分叉和再分发本项目。

https://opensource.org/licenses/MIT

---

## 支持与贡献

欢迎反馈、bug 报告、pull request 和改进。

GitHub：

https://github.com/Saganaki22/AgebypassX

如果你更愿意在经济上支持这个项目，请参阅本 README 顶部的 **💜 支持后续开发**：每一笔捐款都有助于让脚本在 X 不断变化的同时持续可用。

如果 X 更改了其前端架构或功能配置，包含诊断计数器的报告可以帮助我们识别发生了什么变化。

---

# 版本历史

<details>
<summary>展开版本历史（v2.5.2–v1.0）</summary>

## v2.5.2：当前正式版

- 新增第六个拦截层：`XMLHttpRequest.response`，用于浏览器自行解析（`responseType: 'json'`）的 API 响应，门控方式与 `Response.json` 相同。新增 `xhr` 门控计数器。
- 修补器与结构预扫描都会遍历 `Map` 与 `Set` 的值。
- 当页面代码替换或删除 `__INITIAL_STATE__` 访问器时将其装回，并修补替换者所持有的内容。
- 每次遍历都受节点预算约束（完整修补 200,000 个对象，仅媒体清扫 50,000 个），截断计入新增的 `walks over budget` 控制台行。
- 相关键的名称跨加载保存在 `localStorage` 中（最新的 200 个；只存名称）。
- 模拟浏览器测试集从 82 个增加到 91 个。

## v2.5.1

- 解析 X 在时间线中扣留的引用帖：从页面的 `XMLHttpRequest` 流量学习它自己的 `TweetResultByRestId` / `TweetDetail` 请求，逐条引用重放并只替换 ID，修补结果，在"This post is unavailable."的位置渲染一张与 X 一致的卡片。从第一个查询回退到第二个，从而把被扣留的帖子和已删除的区分开。
- 卡片与 X 一致：带主页链接（头像、名字、handle）的头部和一个拉伸开帖链接；认证徽章；`#话题`、`@提及` 和 URL 为真实链接；X 风格视频播放器（进度、时间、静音与音量、含播放速度 / 单视频画质 / 下载的设置、画中画、全屏、原创作者浮层）；带播放/暂停与原创作者的 X 风格 GIF 浮层。
- 节制：最多 3 个请求同时进行，间隔 200 毫秒，每页 60 个，收到 `429` 即停；结果跨刷新缓存（一天，最多 150 条）；只存储非机密的请求形态。关闭方式：`localStorage['nox-experimental-quotes'] = '0'`。
- 诊断面板重写：实时更新，没有 Refresh 按钮；显示已移除的媒体警告、已清除的模糊、引用帖的看到 / 显示 / 不可用 / 失败，以及最近一次真实错误，放在可点击复制的代码块里。
- 模拟浏览器测试集从 50 个增加到 82 个。

## v2.5.0

- 当响应中已包含可用的 X 媒体时，从帖子和媒体条目中移除年龄验证插屏（`blurred_image_interstitial`）；覆盖时间线 JSON、直接帖子响应、原生 X API `Response.json` 载荷以及 TanStack 水合引用。
- 通过打开 `display_sensitive_media` 偏好并清除帖子的 `legacy.possibly_sensitive`，来清除一键敏感内容模糊遮罩，使媒体在内嵌视图、图片查看器以及应用内导航中无需点击 View 即可打开。
- 在状态指示点之后新增页面内诊断面板，并增加 `data observed` 控制台字段以及 `media warnings removed` / `content blur cleared` 计数器。
- 记录以下事实：六个旧版功能开关中有五个在 X 当前版本上已不再被观察到；并记录 2026 年 12 月 1 日的真机验证。
- 模拟浏览器测试集从 29 个增加到 50 个。

## v2.4.1

- 用迭代式遍历替换递归修补遍历，同时保留对深层状态和循环引用的覆盖。
- 保留对 `Object.assign` 已处理的全部状态对象类型的支持。
- 在 fetch 响应门控中识别 GraphQL 功能数组条目，并对已知开关名称使用自有属性检查。
- 避免重复扫描共享/循环的响应分支，同时保留较短路径的覆盖。
- 仅在 body 存在之后挂载指示器；在指示点或样式表被移除、或容器被替换之后将其恢复。
- 新增模拟浏览器回归测试，并将原生函数兼容性限制在名称和参数个数上。

## v2.4.0

### 类型保持的功能写入

功能修改现在会保持 X 原有的表示形式。

支持的形态包括：

```text
boolean → boolean
string  → "true" / "false"
number  → 1 / 0
```

这改善了对使用严格类型比较的功能开关结构的兼容性。

### 校验写入

目标功能的赋值现在会在修改之后回读。

脚本会单独跟踪：

```text
found
changed
writeFailed
```

以便诊断能够区分：

- 某个功能不存在。
- 某个功能已处于期望值。
- 修改成功。
- 修改抛出异常或未生效。

### 高级诊断

点击指示器现在会把详细诊断输出到浏览器控制台。

诊断包括：

```text
当前健康状况
历史错误
每个钩子的门控计数
每个开关的发现次数
每个开关的修改次数
每个开关的处理/写入失败
生日统计
潜在相关键
近期错误
```

已知功能的计数器会预填 `0`，使未被遇到的功能立即可见。

### 校验生日修补

生日处理现在使用：

- 类型保持的标量转换。
- 校验赋值。
- 回读验证。

脚本会跟踪：

```text
birthdate.seen
birthdate.changed
birthdate.failed
```

### 改进的状态模型

指示器现在把：

```text
钩子/遍历健康状况
```

与：

```text
单个功能的写入结果
```

区分开来。

瞬时的钩子/遍历错误可以在一次真正成功的门控修补之后恢复为绿色。

不相关的 `JSON.parse`、`Object.assign` 或响应活动不会错误地清除错误状态。

### 修补失败传播

递归遍历现在会把内部遍历失败传播回发起它的钩子。

只有当某次门控修补在无遍历错误的情况下完成时，钩子才会报告成功恢复。

### 相关键诊断

新增对可能相关键的启发式发现，这些键包含诸如以下术语：

```text
age
birth
minor
sensitive
blur
restrict
verif
interstitial
```

这有助于排查 X 前端的变化，同时清晰地把候选项与已验证的功能开关区分开。

### 🛡️ 延迟 `__INITIAL_STATE__` 保护

如果 AgebypassX 在 X 已经填充以下对象之后才启动：

```js
window.__INITIAL_STATE__
```

则会在安装访问器之前先捕获并修补已有的值。

如果捕获已有属性失败，AgebypassX 会保持其原样，而不是冒状态损坏的风险。

钩子 2–4 仍作为后备拦截路径正常工作。

### 元数据清理

当前的实现被准确地描述为应用状态与已解析响应的拦截。

v2.4.0 不使用也不需要 Webpack 拦截。

---

## v2.3.0

### 指示器快捷键

新增：

```text
Alt + .
```

用于显示或隐藏状态指示器。

该偏好在重载之后保持。

### 性能门控

为原始 JSON 载荷新增了一次性的正则表达式门控。

只有在检测到可能相关的功能名称时，才会执行深度递归遍历。

### 更智能的 Fetch 检查

`Response.json()` 的结果会在完整对象修补器运行之前，先进行一次轻量的深度受限结构扫描。

这大幅减少了对无关响应的不必要遍历。

---

## v2.2.0

### `Response.json` 钩子

新增对以下对象的拦截：

```js
Response.prototype.json
```

因为浏览器原生的 fetch 响应解析可以绕过被覆写的 `JSON.parse`。

### 重复修补支持

循环检测的范围变为单次修补操作。

因此，如果 X 在 SPA 导航之后重新填充了状态对象，它们可以再次被修补。

### 🛡️ 防御性指示器

改进了 `document-start` 下的指示器挂载。

如果页面移除了指示器，它会自动恢复。

### 原生函数兼容性

被包装的原生函数保留其原始的：

```text
.name
.length
```

值。

### GraphQL 功能数组

新增对以下形态的支持：

```js
{
    feature: "feature_name",
    enabled: true
}
```

---

## v2.1.0

### 多钩子架构

引入通过以下方式的拦截：

```text
__INITIAL_STATE__
Object.assign
JSON.parse
```

### 状态指示器

新增绿色/红色状态指示器。

### 🛡️ 加固的修补

改进了对以下情况的防护：

- 循环对象图。
- 会抛出异常的 getter。
- 不可写的属性。
- 意外的应用对象。
- DOM 对象。
- 浏览器全局对象。

---

## v1.3.0： Webpack 版

### Webpack 架构

引入 webpack chunk 拦截，以适配当时的 X 前端架构。

### 增强的检测

新增对敏感媒体相关前端模块和查询的定向处理。

### 高级状态

新增改进的调试和状态信息。

### 多重后备

为网络和 GraphQL 相关路径新增额外的拦截策略。

### 界面改进

扩展了状态指示器和调试界面。

### 改进的调试

新增额外的控制台信息和调试工具。

> v1.3.0 引入的架构不应与现代版 AgebypassX 混淆。v2.x 现在使用应用状态与响应拦截，而不是 webpack chunk 拦截。

---

## v1.2： 增强版

- 新增配置和状态管理改进。
- 新增多种修补策略。
- 改进了用户界面行为。
- 改进了 SPA 导航处理。

---

## v1.1： 可靠性更新

- 新增后备修补方法。
- 改进了错误处理。
- 扩展了修补目标。

---

## v1.0： 初版

- 初始版本。
- 基础的客户端年龄状态修补。
- 基础状态指示器。

</details>

---

## 免责声明

AgebypassX 是一个独立的开源项目，与 X Corp.、Twitter、Tampermonkey 或 Violentmonkey 无关联、未获其认可、亦无任何关联关系。

本项目仅修改客户端应用状态。

X 可能随时更改其前端、功能开关、实验分组、响应结构，或引入额外的服务端限制，这可能导致部分或全部功能停止工作。

请自行酌情使用本软件，并遵守适用于你的法律、平台规则和年龄要求。
