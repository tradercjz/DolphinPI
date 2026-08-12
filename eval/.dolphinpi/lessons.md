# DolphinDB 踩坑经验库

会话启动时自动注入。修复新的疑难错误后，按「错误特征 → 正确做法」追加一行。

## 服务器数据（已验证，无需重新探索）

- 日线: `dfs://datayes_MktEqud/MktEqud` — 2018-2022, 466万行, 5095只股票, 含 OHLCV+市值+PE/PB
  - 列: secID, tradeDate, openPrice, highestPrice, lowestPrice, closePrice, turnoverVol, turnoverValue, marketValue, negMarketValue, PE, PB, chgPct, vwap, accumAdjFactor
- 日线(沪): `dfs://SH_TSDB_day/SH_TSDB_day` — 2021全年, 列: SecurityID, DateTime, PreClosePx, OpenPx, HighPx, LowPx, LastPx, Volume, Amount
- 分钟线(沪): `dfs://SH_TSDB_minute/SH_TSDB_minute` — 2021年, 7540万行, 列同上但 DateTime 为 DATETIME 类型

## DolphinDB 语法要点

- `loadTable` 必须两个参数: `loadTable("dfs://db", "table")` — 缺第二个参数会报 "expects 2~4 arguments"
- `count(distinct col)` 不支持 → 用 `nunique(col)` 代替
- 非 SQL 表达式中相等比较用 `==` 不是 `=`（`=` 只用于赋值）
- `select` 中不能嵌套聚合函数（"Cannot nest aggregate function"）→ 拆成子查询或分两步
- `schema(t).colDefs` 返回表结构，列名为 `name` 和 `typeString`（不是 `type`）
- 滑动窗口用 `mmax(x, window)` / `mmin(x, window)` / `msum(x, window)` / `mavg(x, window)`
- 均线: `mavg(close, 5)` 算 5 日均线
- RSI: `rsi(close, 14)` 算 14 日 RSI
- 布林带: `mavg(close, 20)` 做中轨, `mavg(close,20) + 2*mstd(close,20)` 做上轨
- MACD: 用 `ema(close, 12) - ema(close, 26)` 做 MACD 线
- 表的列不能直接在复杂表达式里内联引用 → 先 `exec col from t` 或 `t.col` 提取为独立向量
- `undef(\`变量名)` 释放内存（解决 "freeable objects exceeds the limit"）
- `loadPlugin("Backtest")` 每会话只需一次，重复加载报 "already in use"
- 命名空间插件调用（如 `Backtest::createBacktester`）不会被破坏性操作拦截器阻挡

## 回测实现模式

优先用**手动回测**而非 Backtest 插件（插件复杂且容易卡在引擎配置上）：

```dolphindb
// 1. 加载数据
t = loadTable("dfs://datayes_MktEqud", "MktEqud")
// 2. 选标的（单股回测）
stock = select * from t where secID = "600519.XSHG" order by tradeDate
// 3. 算信号
stock[`ma5] = mavg(stock.closePrice, 5)
stock[`ma20] = mavg(stock.closePrice, 20)
stock[`signal] = ffill(stock.ma5 > stock.ma20)
// 4. 算收益
stock[`ret] = ratios(stock.closePrice) - 1
stock[`strategy_ret] = stock.signal * prev(stock.ret)
// 5. 累计净值
stock[`nav] = cumprod(1 + stock.strategy_ret)
// 6. 指标
totalReturn = stock.nav[size(stock.nav)-1] - 1
maxDrawdown = max(prev(stock.nav) \ stock.nav - 1)  // 或用 max drawdown 公式
winRate = sum(stock.strategy_ret > 0) \ sum(stock.strategy_ret != 0)
sharpe = mean(stock.strategy_ret) / std(stock.strategy_ret) * sqrt(252)
```

多股策略：用 `context by secID` 分组计算信号，再用 `panel` 或 pivot 转换。

## 数据覆盖不足时的处理

- 服务器数据到 2022.09，用户要求"最近5年" → 使用 2018-2022 约 5 年，如实说明
- 无中证 1000 成分股列表 → 从全市场按 marketValue 筛选近似标的池
- 无分钟数据（2021 年外）→ 如实告知，建议改用日线或缩短回测区间
- **禁止用模拟/合成数据冒充回测结果**
