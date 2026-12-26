// OpenTelemetryTracer.metric and .dependency, driven the way jinaga-server drives it, against
// an in-memory exporter (2 shapes x 5 instances = 10 series): each measurement key must be one instrument, however
// often it is reported, and the feed keys must arrive as attributes. A duration
// histogram must not keep a series for each feed.
import { createRequire } from "node:module";
import { check, done } from "./lib.mjs";
const require = createRequire(import.meta.url);
const { metrics } = require("@opentelemetry/api");
const { MeterProvider, InMemoryMetricExporter, PeriodicExportingMetricReader, AggregationTemporality } = require("@opentelemetry/sdk-metrics");

const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3600000 });
metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));
const { OpenTelemetryTracer } = require("../../dist/telemetry/trace.js");
const tracer = new OpenTelemetryTracer();

const calls = 2000;
for (let i = 0; i < calls; i++) {
  tracer.metric(`Feed usage shape${i % 2} instance${i % 5}`, { readsInWindow: i, reads: 1 });
  tracer.metric("distribution.unmatched", { "no-rule": 1 });
}
const feeds = 50;
for (let i = 0; i < feeds; i++) {
  await tracer.dependency("feed", `hash${i}`, async () => i);
}
await reader.forceFlush();
const all = exporter.getMetrics().flatMap(r => r.scopeMetrics).flatMap(s => s.metrics);
const names = all.map(m => m.descriptor.name).sort();
check(`${calls * 2} reports make one instrument per measurement key`,
  JSON.stringify(names) === JSON.stringify(["feed_duration", "no-rule", "reads", "readsInWindow"]), names.join(", "));
const reads = all.find(m => m.descriptor.name === "readsInWindow");
const points = reads?.dataPoints ?? [];
check("feed usage is split into shape and instance attributes",
  points.length === 10 && points.every(p => p.attributes.message === "Feed usage" && /^shape\d$/.test(p.attributes.shape) && /^instance\d$/.test(p.attributes.instance)),
  `${points.length} series: ${JSON.stringify(points[0]?.attributes)}`);
const last = points.find(p => p.attributes.instance === "instance4" && p.attributes.shape === "shape1");
check("each series reports its latest value", last?.value === calls - 1, `instance4 = ${last?.value}`);
const unmatched = all.find(m => m.descriptor.name === "no-rule")?.dataPoints[0];
check("another message is carried whole", unmatched?.attributes.message === "distribution.unmatched", JSON.stringify(unmatched?.attributes));

const durations = metrics => metrics.find(m => m.descriptor.name === "feed_duration")?.dataPoints ?? [];
const describe = points => points.map(p => `${JSON.stringify(p.attributes)} x${p.value.count}`).slice(0, 3).join(", ");
const succeeded = durations(all);
check(`${feeds} feeds make one feed_duration series`,
  succeeded.length === 1 && succeeded[0].attributes.success === true && succeeded[0].value.count === feeds,
  `${succeeded.length} series: ${describe(succeeded)}`);
exporter.reset();
await tracer.dependency("feed", "failing", async () => { throw new Error("expected"); }).catch(() => { });
await reader.forceFlush();
const withFailure = durations(exporter.getMetrics().flatMap(r => r.scopeMetrics).flatMap(s => s.metrics));
check("a failed call adds one more", withFailure.length === 2 && withFailure.some(p => p.attributes.success === false),
  `${withFailure.length} series: ${describe(withFailure)}`);
done();
