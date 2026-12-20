# Observability and Logging

Frameleaf permanently disables telemetry: no OpenTelemetry SDK, metrics exporter, instrumentation library, or usage collector ships in the server, and the official Docker Compose files do not deploy Prometheus or Grafana.

Update checks never contact external third-party hosts—when enabled, the server queries Frameleaf's own release feed (`api.frameleaf.cloud`), falling back to Frameleaf's GitHub releases. Local release history, container health checks, background job progress, and server logs remain available for operational visibility.

Refer to [Telemetry and automatic reporting](./fork-privacy-suite.md#telemetry-and-automatic-reporting) for details on machine-learning network policy and local diagnostics.

## Structured JSON logging

Frameleaf writes operational logs directly to stdout/stderr in either human-readable console style or structured JSON, never forwarding log streams to remote collectors on its own.

### Switching log formats

Console formatting (`FRAMELEAF_LOG_FORMAT=console`) is the default. To emit newline-delimited JSON suitable for local log shippers or aggregators, set `FRAMELEAF_LOG_FORMAT`:

```env
FRAMELEAF_LOG_FORMAT=json
```

:::tip[Choosing a log format]
Keep `FRAMELEAF_LOG_FORMAT=console` for colorized terminal readability during development or interactive debugging, and switch to `FRAMELEAF_LOG_FORMAT=json` when feeding logs into a production log pipeline.
:::

### JSON event schema

Each JSON log entry captures five core fields:

```json
{"level":"log","pid":42,"timestamp":1772000112405,"message":"Initialized websocket server","context":"WebsocketRepository"}
{"level":"warn","pid":51,"timestamp":1772000112580,"message":"Unable to open /build/www/index.html, skipping SSR.","context":"ApiService"}
{"level":"error","pid":42,"timestamp":1772000112710,"message":"Failed to load plugin sample-plugin:","context":"Error"}
```

- `level` — severity (`log`, `warn`, `error`, etc.)
- `pid` — emitting OS process ID
- `timestamp` — Unix epoch timestamp in milliseconds
- `message` — primary log text
- `context` — originating service or repository name

See [`FRAMELEAF_LOG_FORMAT`](/install/environment-variables.md#general) for related logging variables.
