# signalctl

> 为 AI agent 和人设计的 Grafana 指标、日志、链路 CLI。

从终端查询 Grafana，结果可直接贴入 prompt。每个响应都是结构化 JSON 且 schema 稳定；错误以统一信封写到 stderr，并说明下一步该怎么做。

- **三类遥测数据，一个 CLI** —— 指标（VictoriaMetrics 上的 PromQL）、日志（VictoriaLogs 上的 LogsQL）、链路（VictoriaTraces 的 Jaeger 兼容接口）
- **读取任意数据源** —— `datasources query` 对 MySQL、PostgreSQL、MSSQL 数据源执行只读 SQL（`--sql`），或把原生查询模型（`--body`）传给其它数据源
- **在任何 Grafana 上可用** —— metrics、logs、traces 命令按类型找到兼容的数据源；有多个时用 UID 指定
- **先看有什么，再查询** —— `logs labels`、`metrics labels`、`traces get --stats` 列出真实存在的名字，猜错的名字不会被当成“没有问题”
- **小到放得进 agent 的上下文** —— 每个结果都受 `--max-bytes` 约束（默认 25000），被裁掉时会说明；`logs query --fields`、`traces get --stats`、`metrics range --stats` 返回要点而不是逐行数据
- **严格、可解析的错误信封** —— 任何失败都非零退出，并在 stderr 打印 `{"error": "<code>", "message": "...", "detail": {...}}`；不输出堆栈

## 安装

```sh
npm install
npm run build
```

构建产物为 `dist/index.mjs`。需要 Node.js 18+。

```sh
# 直接运行
node dist/index.mjs --help

# 或全局暴露
npm link   # 之后任意路径可直接用 `signalctl`
```

## 快速上手

```sh
export GRAFANA_SERVER=https://grafana.example.com
export GRAFANA_TOKEN=glsa_xxx...

# 哪些服务在发 trace？
signalctl traces services
# ["frontend","backend"]

# frontend 的哪个操作在出错或变慢？
signalctl traces get frontend --stats --limit 200
# [{operation:"GET /api/cart", spans:120, traces:118, error_spans:30, error_rate:0.25, p95_us:840000,
#   slowest_trace:"b7377bef6c97e4bebe2cacefe372376c", latest_error_trace:"975c8ef6b81bd6c87dc2f4518eb63450"}, ...]

# 其中一条 trace 的 span：服务、操作、耗时、错误
signalctl traces trace 975c8ef6b81bd6c87dc2f4518eb63450

# 日志字段名每个 Grafana 都不同：先查出来，再只要每条记录的三个字段
signalctl logs labels
signalctl logs query 'severity:ERROR AND _stream:{service.name="frontend"}' --fields _time,severity,_msg --limit 10

# 按端点的 QPS，每个序列一行数字
signalctl metrics range \
  'sum by (http_method, http_target) (rate(http_server_request_size_bytes_count[5m]))' \
  --start 1h --stats
```

## 配置

两个必需环境变量：

|变量 | 必需 | 示例 |
|---|---|---|
| `GRAFANA_SERVER` | 是 | `https://grafana.example.com` |
| `GRAFANA_TOKEN` | 是 | `glsa_xxx...`（Grafana 服务账号 token） |

数据源 UID 自动发现：未配置 UID 时，命令会列出数据源，使用唯一兼容的那个（有多个时取标记为默认的那个）。

| 命令族 | 数据源类型 | 显式覆盖 |
|---|---|---|
| `metrics` | `prometheus`、`victoriametrics-metrics-datasource` | `GRAFANA_METRICS_UID` / `--metrics-uid` |
| `logs` | `victoriametrics-logs-datasource` | `GRAFANA_LOGS_UID` / `--logs-uid` |
| `traces` | `jaeger` | `GRAFANA_TRACES_UID` / `--traces-uid` |

无法判定（多个候选或没有候选）时命令以 1 退出并列出看到的数据源，不会静默挑选。显式给出 UID 还能省掉一次列表请求。

`--server`、`--token`、`--metrics-uid`、`--logs-uid`、`--traces-uid`、`--no-color` 在每个命令上都可用，`--flag value` 和 `--flag=value` 均可，放在任意子命令前后均可，参数优先于环境变量。**不读** `.env` 文件——直接 `export` 到 shell。

未知参数、非法的 `--format` 取值、未知命令、缺少或多出的参数都会在发送任何请求之前以 `validation_error` 停止。运行 `signalctl <command> --help` 查看用法、示例和返回形状。

## 用法

每个命令成功时 stdout 输出 JSON（NDJSON 一行一条，或数组），退出码 0。错误以 JSON 信封写到 stderr，退出码非零。没有结果时 stdout 是 `[]`，stderr 给出一个提示，指向列出“有什么”的那条命令。

### 指标

```sh
# 即时 PromQL 查询
signalctl metrics query 'vector(1)' --time now
signalctl metrics query 'up' --time now

# 最近一小时的范围查询
signalctl metrics range 'rate(http_server_request_size_bytes_count[5m])' \
  --start 1h --end now --step 30s

# 同一个查询，改成每个序列一行数字，而不是逐点
signalctl metrics range 'up' --start 1h --stats

# 只看取值最高的 5 个序列
signalctl metrics query 'rate(http_requests_total[5m])' --top 5

# 列出所有指标名（用 `__name__` 这个 label）
signalctl metrics label-values __name__

# 列出时间窗内出现的 label 名
signalctl metrics labels --start 1h --end now

# 列出匹配的 series（重——尽量收窄 selector）
signalctl metrics series '{http_method="POST",service_name="backend"}' \
  --start 1h --limit 50
```

### 日志

```sh
# 这个 Grafana 的日志有哪些字段，以及某个字段的每个取值各有多少条记录
signalctl logs labels
signalctl logs label-values severity

# 只看出错记录里，各字段取值的计数
signalctl logs label-values service.name --query 'severity:ERROR'

# 最近的全部（一个 JSON 数组；无匹配时为 []）
signalctl logs query '*' --limit 100 --start 1h

# 每条记录只要三个字段，而不是全部：体积小好几倍
signalctl logs query '*' --fields _time,severity,_msg --limit 50

# 某服务的 ERROR 日志
signalctl logs query 'severity:ERROR AND _stream:{service.name="frontend"}' --limit 10

# 在 _msg 上做子串匹配
signalctl logs query 'connection' --limit 20

# 按字段取值计数、最常见的消息模式：都在服务端算
signalctl logs query '* | stats by (severity) count() as n'
signalctl logs query '* | collapse_nums | top 5 by (_msg)'

# 最多 5 条匹配记录，每条前后各最多 3 条；匹配的那条会被标出
signalctl logs query 'panic' --around 3 --matches 5

# 改用 NDJSON：每行一条记录
signalctl logs query '*' --limit 100 --format ndjson
```

字段名因环境而异。`signalctl logs labels` 列出这个 Grafana 实际有的字段，常见的在前；`signalctl logs label-values <字段>` 列出每个取值及携带它的记录数；`--query` 让两者都只看匹配的记录。查询语法见 `signalctl logs query --help`。

### 追踪

```sh
# 列出在发 trace 的服务
signalctl traces services

# 某服务按操作统计：多不多、爱不爱出错、慢不慢，并给出可以直接打开的 traceID
signalctl traces get frontend --stats --limit 200

# 只留有失败 span 的 trace；只留慢的。由后端先筛，罕见的也能找到
signalctl traces get frontend --errors --limit 20
signalctl traces get frontend --min-duration 2s --limit 50

# 某服务的近期 trace（summary，payload 小）
signalctl traces get frontend --lookback 1h --limit 20

# 一条 trace 的精简 span 列表：服务、操作、耗时、错误
signalctl traces trace 975c8ef6b81bd6c87dc2f4518eb63450

# 为什么失败：失败的 span 和通向它的路径，健康的兄弟节点不列
signalctl traces trace 975c8ef6b81bd6c87dc2f4518eb63450 --errors

# 每个 span ID、tag 和 process（数百 KB：得放开输出预算）
signalctl traces trace 975c8ef6b81bd6c87dc2f4518eb63450 --raw --max-bytes 0
```

不带 `--raw` 的 `traces get` 每条 trace 返回一个摘要，`traces trace` 返回精简的 span 列表，两者都小到可以放进任何 prompt。`--errors` 和 `--min-duration` 会交给后端，由它先筛再计数，所以 `--limit` 数的是符合条件的 trace。span 的 `error` 标签为真或 `otel.status_code` 为 `ERROR` 时算失败。`--raw` 返回完整 Jaeger JSON，单条 trace 通常就会超出输出预算（见下文）。

### 数据源

```sh
signalctl datasources list                    # stdout 输出 JSON
signalctl datasources list --format table     # 人类可读表格

# 对 MySQL / PostgreSQL / MSSQL 数据源执行只读 SQL（按名称或 UID 指定）
signalctl datasources query mysql --sql 'SELECT 1 AS one'

# 先看有什么可查：库，然后是表和列
signalctl datasources query mysql --sql 'SHOW DATABASES'
signalctl datasources query mysql --sql "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema = 'my-db'"
signalctl datasources query mysql --sql 'DESCRIBE `my-db`.users'

signalctl datasources query mysql --sql 'SELECT id, name FROM `my-db`.users LIMIT 5'

# 其它数据源：传入它原生的查询模型
signalctl datasources query VictoriaMetrics --body '{"expr":"vector(1)","instant":true}'

# 长语句免受 shell 转义困扰
signalctl datasources query mysql --sql - < query.sql
```

`--sql` 与 `--body` 必须且只能给一个。`--sql` 只用于 `mysql`、`postgres`、`mssql` 类型的数据源，语句必须以 SELECT、WITH、SHOW、DESCRIBE、DESC 或 EXPLAIN 开头，只能是单条语句，且不含 INTO、FOR UPDATE、FOR SHARE、LOCK IN SHARE MODE；EXPLAIN 之后只能是 SELECT。没有绕过开关，被拒绝的语句不会发出。`--body` 里的 `rawSql` 也经过同一套检查。

数据源常常没有默认库。这时 `SHOW TABLES` 会失败且原因被 Grafana 隐藏，表必须写成 `库.表`。在 MySQL、PostgreSQL 和 SQL Server 上都可行的做法是先查 `information_schema.tables`，再查 `information_schema.columns`；MySQL 另有 `SHOW DATABASES` 和 `DESCRIBE`。带连字符的名字必须加引号，例如 `` `my-db`.users ``。

行数受 `--limit`（默认 100）限制。这个上限只作用于打印出来的行，SQL 是原样执行的，所以查询本身要用 `WHERE` 或 `LIMIT` 收窄。发生截断时 stderr 输出 `{"warning":"result_truncated","returned":N,"total":T,"hint":"..."}`，退出码仍为 0。

## 命令清单

```sh
signalctl version

signalctl metrics query <promql>           [--time now|5m|ISO|unix] [--top N] [--format json|ndjson|table]
signalctl metrics range <promql>           [--start 1h] [--end now] [--step 30s] [--stats] [--top N] [--format json|table]
signalctl metrics series <selector>        [--start 1h] [--end now] [--limit N]
signalctl metrics labels                   [--start 1h] [--end now]
signalctl metrics label-values <label>     [--start 1h] [--end now]

signalctl logs labels                      [--query <logsql>] [--start 1h] [--end now]
signalctl logs label-values <field>        [--query <logsql>] [--limit 1000] [--start 1h] [--end now]
signalctl logs query <logsql>              [--limit N] [--start 1h] [--end now] [--fields a,b,c] [--around N --matches M] [--format json|ndjson]

signalctl traces services
signalctl traces get <service>             [--lookback 1h] [--limit N] [--errors] [--min-duration 500ms] [--stats | --raw]
signalctl traces trace <traceID>           [--errors | --raw]

signalctl datasources list                 [--format json|table]
signalctl datasources query <名称或UID> --sql '<只读 SQL>'        # --sql 与 --body 二选一
signalctl datasources query <名称或UID> --body '<查询模型 JSON>'    # 两者都用下面这行的选项
                                           [--start 1h] [--end now] [--limit N] [--format json|ndjson|table] [--timeout ms]
```

`datasources` 也可写作 `datasource`、`ds`。所有子命令接受的全局参数，放在任意位置均可：`--server`、`--token`、`--metrics-uid`、`--logs-uid`、`--traces-uid`、`--max-bytes`、`--no-color`。`signalctl --version` 与 `signalctl version` 输出相同。

每个命令都支持 `--help`：一页里有可复制的示例、返回形状，以及用对它所需要知道的事。`signalctl --help` 给出每个问题该用哪条命令。

## 输出 Schema

所有返回形状都是稳定的，可当作公开 API。时长单位是微秒（`*_us`）；span 和 trace 的 `status` 取 `ok | error | unset`。

**指标（即时）** —— `[{metric: Record<string,string>, value: [unix_seconds, string]}, ...]`

**指标（范围）** —— `[{metric, values: [[unix_seconds, string], ...]}, ...]`；带 `--stats` 时为 `[{metric, points, min, max, avg, last}, ...]`（数字；没有数值样本的序列为 `null`）

**指标（labels / label-values / series）** —— 分别为 `string[]` / `string[]` / `[{label:value, ...}, ...]`

**日志（labels）** —— `string[]`，常见的字段在前

**日志（label-values）** —— `[{value, hits}, ...]`，最常见的在前；字段的去重取值数超过 `--limit` 时 `hits` 为 `0`

**日志（默认）** —— `[{_time, _msg, _stream, _stream_id, <字段>, ...}, ...]`；带 `--fields` 时只保留记录上确有的那些字段；带 `--around N` 时匹配的那条带 `"_match":true`，每条记录还带 `_chunk`，即它属于第几条匹配：

```json
[{"_time":"2025-01-01T00:00:00Z","_msg":"...","_stream":"{...}","_stream_id":"...","service.name":"...","severity":"..."}]
```

**追踪（summary）** —— `[{traceID, rootSpan, spanCount, errorCount}, ...]`：

```json
[{
  "traceID":"975c8ef6b81bd6c87dc2f4518eb63450",
  "rootSpan":{
    "service":"frontend",
    "operation":"db.transaction.rollback",
    "duration_us":1166,
    "startTime":"2026-09-03T03:38:51.622Z",
    "status":"unset"
  },
  "spanCount":2,
  "errorCount":0
}]
```

`status` 由 OTel 的 `otel.status_code`（`UNSET=0`、`OK=1`、`ERROR=2`）或布尔型 `error` tag 推导。有多个根 span 的 trace 取第一个作为 `rootSpan`。

**追踪（`traces get --stats`）** —— 该服务的每个操作一行，运行次数多的在前：

```json
[{"operation":"GET /api/cart","spans":120,"traces":118,"error_spans":30,"error_rate":0.25,"p50_us":12000,"p95_us":840000,"max_us":1800000,"slowest_trace":"b7377bef6c97e4bebe2cacefe372376c","latest_error_trace":"975c8ef6b81bd6c87dc2f4518eb63450"}]
```

`spans` 是这个操作在取回的 trace 里运行了多少次，`traces` 是其中出现在多少条 trace 里，`error_rate` 是它失败的 span 所占的比例（0 到 1）。同一批 trace 里其它服务的 span 不计入，所以这些行描述的是被查询的那个服务，而不是调用它的服务。`slowest_trace` 和 `latest_error_trace` 是接下来可以用 `traces trace` 打开的链路；操作没有失败时后者为 `null`。这些数字只覆盖取回的那些 trace，`--limit` 就是样本量。

**追踪（`traces trace`）** —— 一条 trace 的扁平瀑布图：

```json
[{
  "traceID":"975c8ef6b81bd6c87dc2f4518eb63450",
  "startTime":"2026-09-03T03:38:51.622Z",
  "duration_us":1166,
  "spanCount":2,
  "errorCount":1,
  "spans_shown":2,
  "spans":[
    {"depth":0,"service":"frontend","operation":"GET /cart","offset_us":0,"duration_us":1166,"status":"error"},
    {"depth":1,"service":"cart","operation":"SELECT cart","offset_us":80,"duration_us":900,"status":"error","error":"connection refused"}
  ]
}]
```

`spans` 按开始时间排序。`depth` 是在根 span 之下的嵌套层级：根 span 是 `0`，父 span 没有被返回的也是 `0`。`offset_us` 从 trace 开始算起。`error` 是失败 span 记录下来的原因。span ID 和其它所有 tag 在 `--raw` 里。带 `--errors` 时 `spans` 只含失败的 span 和通向它的路径；`spanCount` 和 `errorCount` 仍统计整条 trace，`spans_shown` 是实际列出的数量。

**追踪（`--raw`）** —— 透传 Jaeger JSON：`[{traceID, spans:[...], processes:{...}}, ...]`。

**datasources list** —— `[{uid, name, type, isDefault, url}, ...]`：其它命令需要的信息，而不是全部设置。

**datasources query** —— `[{<列名>: <值>, ...}, ...]`，零行为 `[]`：
  - 值字段带 labels 时，每行多一个 `labels` 对象；
  - 响应含多个帧时，每行带 `frame` 键（帧名，没有则用序号）；
  - `time` 列是带毫秒的 ISO 8601 UTC 字符串；超出 `9007199254740991` 的整数是字符串，数字原样；DECIMAL 在 Grafana 侧已被舍入为浮点，BINARY 有损。

Grafana 会把多数数据库错误隐藏为 `query failed - please inspect Grafana server log for details`：常见原因是表不存在、数据源没有默认库（要写 `库.表`）、没有权限、GROUP BY 查询里 ORDER BY 了非聚合列。结果集有重名列会直接失败，请加别名。

## 输出预算

agent 的上下文是稀缺资源，所以每个命令的输出都控制在 `--max-bytes` 之内（默认 25000；`0` 表示不设预算）；更长的输出会被 agent 框架从 JSON 中间截断，而且不会说明。

| 情形 | stdout | stderr | 退出码 |
|---|---|---|---|
| 全部放得下 | 完整结果 | 无 | 0 |
| 有结果被裁掉 | 放得下的前面那些 | `{"warning":"result_truncated","returned":N,"total":T,"budget_bytes":B,"hint":"..."}` | 0 |
| 单条结果就大到打不出 | 空 | `{"error":"result_too_large",...}`，说明该怎么办 | 1 |
| 完全没有结果 | `[]` | `{"warning":"empty_result","hint":"..."}`，指向列出“有什么”的命令 | 0 |

提示会说明怎样得到更小的答案：`logs query --fields _time,severity,_msg`、`metrics range --stats` 或更大的 `--step`、更小的 `--limit`、更窄的时间范围，或更大的 `--max-bytes`。用 `--fields` 要的日志字段如果任何记录上都没有，会以 `{"warning":"missing_fields","fields":[...],...}` 报告，命令不失败。

## 错误处理

任何失败都在 stderr 输出一个 JSON 对象并退出非零。`message` 说明下一步怎么做，`detail` 保留原因：上游出错时有 HTTP 状态码、请求路径和响应体，数据源拒绝查询时有完整响应。不输出堆栈。

```jsonc
{"error":"auth_error","message":"GRAFANA_TOKEN is not set (export it or pass --token)"}
{"error":"validation_error","message":"unknown argument --formt for \"signalctl datasources list\"; did you mean --format?. Valid arguments: --server, ... (see --help)","detail":{"argument":"--formt","suggestion":"--format","valid":[...]}}
{"error":"validation_error","message":"grafana rejected the request (HTTP 422, GET /api/datasources/proxy/uid/abc/api/v1/query?query=%28...): error when executing query=\"(\" ...: singleExpr: unexpected token \"\"","detail":{"status":422,"method":"GET","path":"/api/datasources/proxy/uid/abc/api/v1/query?query=%28&time=...","body":{"status":"error","errorType":"422","error":"..."}}}
{"error":"auth_error","message":"grafana rejected the request (HTTP 403, GET /api/datasources): Forbidden. Check the token (GRAFANA_TOKEN / --token); listing and inspecting datasources needs the \"datasources:read\" permission","detail":{...}}
{"error":"not_found","message":"grafana has nothing at GET /api/datasources/proxy/uid/abc/api/v1/query (HTTP 404). No datasource has uid \"abc\": run \"signalctl datasources list\" and select one with --metrics-uid, --logs-uid or --traces-uid.","detail":{...}}
{"error":"result_too_large","message":"One result is 312004 bytes, over the --max-bytes budget of 25000, so nothing was printed. Drop --raw for the compact span list, or raise --max-bytes.","detail":{"bytes":312004,"maxBytes":25000}}
{"error":"timeout","message":"request timed out after 30000ms (GET ...). Narrow the time range (--start / --end), raise --step or lower --limit"}
{"error":"network_error","message":"network error calling GET https://grafana.example.com/api/health: fetch failed"}
{"error":"server_error","message":"grafana upstream error (HTTP 500, GET ...)","detail":{...}}
{"error":"parse_error","message":"failed to parse JSON response from GET ...","detail":{"snippet":"..."}}
{"error":"internal_error","message":"..."}
```

退出码稳定：`0` 成功，`1` 任何错误。成功的命令可能在 stderr 输出一个 `warning` 对象（见上面的输出预算），它从不与 stdout 混在一起。

## 设计决策

几条决定这个 CLI 行为的选择：

- **默认在服务端过滤。** `--start/--end/--limit/--lookback` 被拼进上游 URL 的查询参数。重活由数据源做，CLI 从不多下载数据。
- **要小而够用的答案，而不是完整的答案。** 调用方通常是上下文有限的 agent。每个结果都受 `--max-bytes` 约束，被裁掉时警告会说明怎样得到更小的答案。链路默认给摘要或精简列表，除非要求 `--raw`。`--stats` 返回聚合值而不是逐行数据。
- **由工具来挑，而不是让读者去找。** `traces get --errors --min-duration` 让后端选出值得打开的链路，`--stats` 的每一行给出下一步该打开的链路，`traces trace --errors` 只给通向失败的路径，`logs label-values` 和 `| stats` 不读记录就得到计数，`--top` 只留最高的序列。
- **先列出有什么。** 每一类数据都有发现命令（`metrics labels`、`logs labels`、`traces get --stats`），空结果会附带指向它的提示：否则猜错的名字会被当成“没有问题”。
- **单一错误信封写 stderr。** stdout/stderr 不混用，不输出堆栈。Agent 把 stdout 喂给 JSON 解析器时不用担心交错。
- **不读 `.env` 文件。** 强制显式配置，避免“哪个 env 文件生效”的歧义。
- **没有写操作。** Logs v1 是只读的；VictoriaLogs 有 `/insert/logsql/stream` 接口，我们刻意不暴露。`datasources query` 在发送前检查每条语句，且没有绕过手段。数据源自己的数据库用户仍是真正的边界：只读校验防的是 agent 的失误，不是对付蓄意攻击者的沙箱。
- **不内置数据源 UID。** 每个命令按类型发现数据源，选择不明确时拒绝挑选。

## 开发

```sh
npm run dev          # tsdown --watch
npm run typecheck    # tsc --noEmit
npm run lint         # biome check
npm run lint:fix     # biome check --write
npm run format       # biome format --write
npm test             # vitest run（单测，约 89% 行覆盖）
npm run coverage     # vitest run --coverage
INTEGRATION=1 npm test   # 同时运行 src/__tests__/e2e.test.ts 里的真实环境检查，目标是由
                        # GRAFANA_SERVER + GRAFANA_TOKEN 指定的 Grafana。只读，但都是真实请求：
                        # 数据源列表、标签名、服务名、一条日志，以及在 SQL 数据源上执行 SELECT 1 这类语句。
                        # 不带 INTEGRATION 的 `npm test` 不会加载这个文件。
```

工具链刻意精简：`tsdown` 打包（TypeScript 不参与打包，只做类型检查），`vitest` 测试，`biome` 格式化 + lint。

## 限制 & 路线图

**不在范围内：**
- `traces operations` 接口 —— VictoriaTraces 不支持。`traces get --stats` 改为从近期 trace 里得出一个服务的操作列表。
- 写操作 —— 不插入日志或指标。SQL 在发送前检查且没有绕过手段，但 `pg_sleep`、`LOAD_FILE` 这类有副作用的函数不在过滤之列；那里的边界是数据源的数据库用户。
- 统计在客户端完成 —— `traces get --stats` 和 `metrics range --stats` 描述的是命令取回的那些行，不是后端的全部数据。
- 多套凭据 —— 一次调用只连一个 Grafana。

## 许可证

MIT