import { metrics } from "@opentelemetry/api";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-grpc";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-grpc";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-grpc";
import { Resource } from "@opentelemetry/resources";
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from "@opentelemetry/sdk-node";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { readMetricExportInterval } from "./exportInterval";

let sdk: NodeSDK | undefined;
let meterProvider: MeterProvider | undefined;

const OTEL_EXPORTER_OTLP_ENDPOINT = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
const OTEL_SERVICE_NAME = process.env.OTEL_SERVICE_NAME;

// Set up telemetry if endpoint is configured
if (OTEL_EXPORTER_OTLP_ENDPOINT) {
    // An invalid interval throws here, while the module loads, so the process
    // exits before it starts to serve.
    const exportIntervalMillis = readMetricExportInterval();

    // getNodeAutoInstrumentations reads this variable, and instruments every
    // library it knows when it is unset. The hooks on pg, net, dns and express
    // slow a busy replicator even for a trace that is not sampled, so only http
    // is instrumented unless an operator asks for more.
    if (!process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS?.trim()) {
        process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS = "http";
    }

    const traceExporter = new OTLPTraceExporter({
        url: OTEL_EXPORTER_OTLP_ENDPOINT
    });
    const loggerExporter = new OTLPLogExporter({
        url: OTEL_EXPORTER_OTLP_ENDPOINT
    });
    const logRecordProcessor = new BatchLogRecordProcessor(loggerExporter);
    const metricExporter = new OTLPMetricExporter({
        url: OTEL_EXPORTER_OTLP_ENDPOINT
    });
    meterProvider = new MeterProvider({
        resource: new Resource({
            [ATTR_SERVICE_NAME]: OTEL_SERVICE_NAME || 'jinaga-replicator',
        }),
        readers: [new PeriodicExportingMetricReader({
            exporter: metricExporter,
            exportIntervalMillis
        })]
    });
    metrics.setGlobalMeterProvider(meterProvider);

    sdk = new NodeSDK({
        traceExporter,
        instrumentations: [getNodeAutoInstrumentations()],
        resource: new Resource({
            [ATTR_SERVICE_NAME]: OTEL_SERVICE_NAME || 'jinaga-replicator',
        }),
        logRecordProcessors: [logRecordProcessor]
    });

    sdk.start();
    console.log('Tracing enabled');
}

export default async function shutdownTelemetry() {
    if (!sdk) {
        return;
    }
    // The SDK does not own the meter provider created above, so it is shut down
    // here too. That exports what was recorded since the last interval. Each is
    // reported on its own, so a failure of one does not cut the other short.
    await Promise.all([
        sdk.shutdown()
            .then(() => console.log('Tracing terminated'))
            .catch((error: any) => console.log('Error terminating tracing', error)),
        meterProvider?.shutdown()
            .catch((error: any) => console.log('Error terminating metrics', error))
    ]);
}
