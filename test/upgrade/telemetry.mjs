// telemetry/initialize.ts, which acts when it is loaded, so each case runs in a
// child process. A small gRPC stub stands in for the collector: it answers every
// request with an empty message and records the metric exports.
import { spawn } from "node:child_process";
import http2 from "node:http2";
import { fileURLToPath } from "node:url";
import { check, done } from "./lib.mjs";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const observedMs = 3000;

// Loads the module, reports what is instrumented, waits, then records a counter
// and shuts down at once.
const child = `
const shutdownTelemetry = require("./dist/telemetry/initialize.js").default;
const http = require("http");
const pg = require("pg");
const { metrics } = require("@opentelemetry/api");
const meter = metrics.getMeter("harness");
meter.createCounter("early_counter").add(1);
process.send({ http: !!http.Server.prototype.emit.__wrapped, pg: !!pg.Client.prototype.query.__wrapped });
setTimeout(async () => {
  process.send("observed");
  meter.createCounter("last_counter").add(1);
  await shutdownTelemetry();
  process.exit(0);
}, ${observedMs});`;

async function run(settings, { collector = true } = {}) {
  const exports = [];
  const server = http2.createServer();
  server.on("stream", (stream, headers) => {
    const chunks = [];
    stream.on("data", chunk => chunks.push(chunk));
    stream.on("end", () => {
      if (headers[":path"].includes("MetricsService")) exports.push(Buffer.concat(chunks));
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end(Buffer.alloc(5));
    });
    stream.on("error", () => { });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("OTEL_")) delete env[name];
  if (collector) env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
  const node = spawn(process.execPath, ["-e", child], {
    cwd: repo, env: { ...env, ...settings }, stdio: ["ignore", "ignore", "pipe", "ipc"]
  });
  const result = { stderr: "", exports };
  node.stderr.on("data", chunk => result.stderr += chunk);
  node.on("message", message => {
    if (message === "observed") result.observed = exports.length;
    else result.wrapped = message;
  });
  const timer = setTimeout(() => node.kill("SIGKILL"), 30000);
  result.code = await new Promise(resolve => node.on("close", resolve));
  clearTimeout(timer);
  server.close();
  return result;
}

const [defaults, empty, both, fast, invalid, tooLong, off] = await Promise.all([
  run({}),
  run({ OTEL_NODE_ENABLED_INSTRUMENTATIONS: "", OTEL_METRIC_EXPORT_INTERVAL: "" }),
  run({ OTEL_NODE_ENABLED_INSTRUMENTATIONS: "http,pg" }),
  run({ OTEL_METRIC_EXPORT_INTERVAL: "500" }),
  run({ OTEL_METRIC_EXPORT_INTERVAL: "soon" }),
  run({ OTEL_METRIC_EXPORT_INTERVAL: "2147483648" }),
  run({ OTEL_METRIC_EXPORT_INTERVAL: "soon" }, { collector: false })
]);

const instrumented = r => JSON.stringify(r.wrapped);
for (const [name, r] of [["with no other setting", defaults], ["with both settings empty", empty]]) {
  check(`T1 ${name}, http is instrumented and pg is not`, r.wrapped?.http === true && r.wrapped?.pg === false, instrumented(r));
  check(`T3 ${name}, nothing is exported in the first ${observedMs / 1000} seconds`, r.observed === 0, `${r.observed} exports`);
}
check("T2 OTEL_NODE_ENABLED_INSTRUMENTATIONS=http,pg instruments both", both.wrapped?.http === true && both.wrapped?.pg === true, instrumented(both));
check("T4 OTEL_METRIC_EXPORT_INTERVAL=500 exports about every 500 ms", fast.observed >= 4 && fast.observed <= 7, `${fast.observed} exports in ${observedMs} ms`);
for (const [value, r] of [["soon", invalid], ["2147483648", tooLong]]) {
  check(`T5 OTEL_METRIC_EXPORT_INTERVAL=${value} stops the process, naming the variable and the value`,
    r.code > 0 && r.stderr.includes("OTEL_METRIC_EXPORT_INTERVAL") && r.stderr.includes(`"${value}"`), `exit ${r.code}`);
}
check("T5 without an endpoint the interval is not read", off.code === 0, `exit ${off.code}`);
check("T6 a counter recorded just before shutdown reaches the collector",
  defaults.code === 0 && defaults.exports.some(body => body.includes("last_counter")), `${defaults.exports.length} exports, exit ${defaults.code}`);
done();
