export const defaultMetricExportInterval = 15000;

// setInterval cannot wait longer than this many milliseconds. Given more, Node
// waits 1 ms, which would export continuously.
const maxMetricExportInterval = 2147483647;

// Reads OTEL_METRIC_EXPORT_INTERVAL, OpenTelemetry's own variable for the time
// between metric exports, in milliseconds. Every export sends every series
// again, so a short interval is costly on a busy replicator.
//
// Unset or empty means the default, because a container that declares the
// variable without a value supplies an empty string. Any other value that is
// not a usable whole number is refused rather than guessed at.
export function readMetricExportInterval(value: string | undefined = process.env.OTEL_METRIC_EXPORT_INTERVAL): number {
    const trimmed = value?.trim() ?? "";
    if (trimmed === "") {
        return defaultMetricExportInterval;
    }
    const milliseconds = /^[0-9]+$/.test(trimmed) ? Number(trimmed) : NaN;
    if (!(milliseconds >= 1 && milliseconds <= maxMetricExportInterval)) {
        throw new Error(`The environment variable OTEL_METRIC_EXPORT_INTERVAL is set to ${JSON.stringify(value)}, which is not a whole number of milliseconds from 1 to ${maxMetricExportInterval}. The default is ${defaultMetricExportInterval}.`);
    }
    return milliseconds;
}
