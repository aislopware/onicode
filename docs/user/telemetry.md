# Error reports and diagnostics

Onicode sends no product analytics.

## Error reports

Some release builds send error reports to their publisher: crashes, errors, a sample of performance traces, a replay of the screen around an error with all text, media and links masked, and a count of app sessions so crash rates can be measured. Reports leave out log details, URL queries and your home folder path, but an error message or a desktop crash dump can still hold a fragment of what the app was working on. Turn them off for the desktop app and for each environment's server in **Settings → Diagnostics → Error reports**, or on mobile in **Settings → About → Diagnostics**, then restart. Builds from source send nothing.

## Report a bug

In builds that send error reports, describe the problem and send it straight to the build's publisher. It goes with a short masked screen replay from before you opened the report, and recent errors. On desktop, choose **Help → Report a Bug…**, run **Report a bug** from the command palette, or use the button in **Settings → Diagnostics**. On mobile, shake the device, or tap **Report a bug** in **Settings → About → Diagnostics**, where you can also turn off shaking. Error screens have a **Report this bug** button that links the report to that error. On mobile the report carries a screenshot with text and images masked, which you can leave out. On desktop a screenshot goes only if you tick it, and it is not masked, so check it first. Bug reports need error reports on; with them off, use a GitHub issue instead.

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is separate from Onicode telemetry, and Off does not stop it.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`ONICODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `ONICODE_OTLP_HEADERS` / `ONICODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `ONICODE_OTLP_*_URL` plus `ONICODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
