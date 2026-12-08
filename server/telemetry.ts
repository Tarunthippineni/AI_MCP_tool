import { randomBytes } from 'node:crypto';

export type GenAiSpanKind = 'invoke_agent' | 'chat' | 'execute_tool';

export interface GenAiSpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: GenAiSpanKind;
  tenantId: string;
  model?: string;
  provider?: string;
  toolName?: string;
  toolSource?: string;
  inputTokens?: number;
  outputTokens?: number;
  finishReason?: string;
  durationMs: number;
  status: 'ok' | 'error';
  startedAt: string;
  endedAt: string;
}

export class GenAiTelemetry {
  private readonly spans: GenAiSpanRecord[] = [];
  private readonly maxBuffer = 500;

  createTraceId(): string {
    return randomBytes(16).toString('hex');
  }

  createSpanId(): string {
    return randomBytes(8).toString('hex');
  }

  /**
   * Emits privacy-safe OpenTelemetry GenAI metadata spans (never raw prompts, secrets, or PII).
   */
  recordSpan(span: GenAiSpanRecord): GenAiSpanRecord {
    this.spans.push(span);
    if (this.spans.length > this.maxBuffer) {
      this.spans.splice(0, this.spans.length - this.maxBuffer);
    }
    return span;
  }

  getRecentSpans(tenantId: string, limit = 50): GenAiSpanRecord[] {
    return this.spans
      .filter((s) => s.tenantId === tenantId)
      .slice(-Math.min(200, Math.max(1, limit)))
      .reverse();
  }

  getMetricsSummary(tenantId: string): {
    totalSpans: number;
    avgOperationDurationMs: number;
    totalInputTokens: number;
    totalOutputTokens: number;
  } {
    const scoped = this.spans.filter((s) => s.tenantId === tenantId);
    const chatSpans = scoped.filter((s) => s.name === 'chat');
    const avgDuration =
      scoped.length > 0
        ? Math.round(scoped.reduce((acc, s) => acc + s.durationMs, 0) / scoped.length)
        : 0;
    const totalInput = chatSpans.reduce((acc, s) => acc + (s.inputTokens ?? 0), 0);
    const totalOutput = chatSpans.reduce((acc, s) => acc + (s.outputTokens ?? 0), 0);
    return {
      totalSpans: scoped.length,
      avgOperationDurationMs: avgDuration,
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
    };
  }
}
