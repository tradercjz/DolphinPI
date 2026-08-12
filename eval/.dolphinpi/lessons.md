# DolphinDB 踩坑经验库

## 服务器数据（已验证）

- 日线: `loadTable("dfs://datayes_MktEqud", "MktEqud")` — 2018-2022, 5095只股票
  - 列: secID, tradeDate, openPrice, highestPrice, lowestPrice, closePrice, turnoverVol, turnoverValue, marketValue, negMarketValue, PE, PB, chgPct, vwap
- 日线(沪): `loadTable("dfs://SH_TSDB_day", "SH_TSDB_day")` — 2021全年
  - 列: SecurityID, DateTime, OpenPx, HighPx, LowPx, LastPx, Volume, Amount
- 分钟线(沪): `loadTable("dfs://SH_TSDB_minute", "SH_TSDB_minute")` — 2021年, 7540万行

## 语法要点

- `loadTable` 必须两个参数: `loadTable("dfs://db", "table")`
- `count(distinct col)` 不支持 → 用 `nunique(col)`
- 相等比较用 `==` 不是 `=`（`=` 是赋值）
- 均线: `mavg(close, N)` / RSI: `rsi(close, 14)` / EMA: `ema(close, N)`
- 滑动窗口: `mmax(x, N)`, `mmin(x, N)`, `mstd(x, N)`
- `schema(t).colDefs` 列名为 `name` 和 `typeString`
- `undef(\`变量名)` 释放内存
- 插件每会话加载一次，重复加载报错
- 手动回测优于 Backtest 插件（插件配置复杂易卡）

## 数据覆盖不足时

- 数据到 2022.09，用户要"最近5年" → 用 2018-2022 约5年，如实说明
- 无中证1000成分股 → 按市值筛选近似
- 禁止用模拟数据冒充回测结果
