import { NodeTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { Resource } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { trace, type Tracer } from "@opentelemetry/api";

let tracer: Tracer | undefined;

export function initTelemetry(): Tracer {
  if (tracer) return tracer;

  const exporterUrl = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

  const provider = new NodeTracerProvider({
    resource: new Resource({ [ATTR_SERVICE_NAME]: "llm-gateway" }),
    // BatchSpanProcessor exports asynchronously off the hot path; if no
    // collector endpoint is configured, spans are created but never flushed
    // over the network (no-op export target), keeping this safe for local dev.
    spanProcessors: exporterUrl
      ? [new BatchSpanProcessor(new OTLPTraceExporter({ url: exporterUrl }))]
      : [],
  });

  provider.register();
  tracer = trace.getTracer("llm-gateway");
  return tracer;
}

export function getTracer(): Tracer {
  return tracer ?? initTelemetry();
}
