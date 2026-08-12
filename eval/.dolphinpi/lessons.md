# DolphinDB 踩坑经验库

会话启动时自动注入。修复新的疑难错误后，按「错误特征 → 正确做法」追加一行。

- loadTable 大表后反复重载会报 "The size of freeable objects exceeds the limit" — 复用已加载的表变量（会话内持久），不再需要时 `undef(\`变量名)` 释放内存
- `loadPlugin("Backtest")` 报 "module already in use" — 插件每个会话只需加载一次，重复调用会报错；先加载一次后直接调用 `Backtest::函数名`
- 非 SQL 表达式里用 `=` 比较会报 Syntax Error — DolphinDB 脚本中相等判断用 `==`，`=` 只用于赋值
- select 中不能嵌套聚合函数（"Cannot nest aggregate function"）— 拆成子查询或分两步 select
- Backtest 插件 appendQuotationMsg 要求 tradeTime 列为 TIMESTAMP 类型 — 建表/转换时先用 `timestamp()` 转好类型
- 滑动窗口最值用 `mmax(X, window)` / `mmin(X, window)`，不是 max(X, window)
- 表的列不能直接在复杂表达式里内联引用 — 先 `exec col from t` 或 `t.col` 提取为独立向量变量再计算
