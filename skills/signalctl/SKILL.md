---
name: signalctl
description: Query Grafana observability data via the signalctl CLI — metrics (PromQL/VictoriaMetrics), logs (LogsQL/VictoriaLogs), traces (Jaeger/VictoriaTraces), and any datasource (read-only SQL on MySQL/PostgreSQL/MSSQL, or the datasource's native query). Use when investigating incidents, checking service health, searching logs, analyzing slow or failed requests, listing metrics/labels, inspecting datasources, or reading rows from a database behind Grafana.
---

# signalctl

A read-only CLI for one Grafana instance: metrics, logs, traces, and any other datasource. The tool carries its own reference. This page holds only what the tool cannot tell you.

## Run it

```sh
export GRAFANA_SERVER=https://grafana.example.com
export GRAFANA_TOKEN=glsa_xxx...
npx -y signalctl@latest <command>      # or an installed `signalctl`; Node >= 18
```

Needs signalctl 0.2.0 or later (`signalctl version`). An older one drops the flags it does not know without a word.

## Let the tool tell you the rest

- `signalctl --help` maps each question to the command that answers it, and says how traces, logs and metrics connect.
- `signalctl <command> --help` has that command's arguments, an example, its output shape and its pitfalls. Read it before a command you have not used. It is the tool's own text, so it is never out of step with the tool.

## Working as an agent

- Look before you query. Metric names, log field names and service names differ per Grafana, and a guessed name returns an empty result, which looks the same as "nothing is wrong".
- Take the small answer first (`--limit`, `--fields`, `--stats`) and widen from there. Context is the scarce resource.
- Read stderr even when the command succeeds: a `warning` object says when an answer was cut or came back empty, and what to do about it.
