export type MetricLabels = Record<string, string>;

export interface MetricsSink {
  inc(name: string, labels?: MetricLabels): void;

  set(name: string, value: number, labels?: MetricLabels): void;
}

export interface MetricDeclaration {
  name: string;
  type: 'counter' | 'gauge';
  help: string;
  labelNames: readonly string[];
}

export const SDK_METRICS = [
  {
    name: 'intents_indexer_head_block',
    type: 'gauge',
    help: 'Latest hub chain block number returned by the RPC endpoint',
    labelNames: ['indexer']
  },
  {
    name: 'intents_indexer_event_queue_size',
    type: 'gauge',
    help: 'Events waiting in the indexer queue',
    labelNames: ['indexer']
  },
  {
    name: 'intents_indexer_events_total',
    type: 'counter',
    help: 'Indexer events: processed, retried after a failed attempt, dropped after the last retry',
    labelNames: ['indexer', 'result']
  },
  {
    name: 'intents_indexer_ws_reconnects_total',
    type: 'counter',
    help: 'Indexer WebSocket reconnects',
    labelNames: ['indexer']
  }
] as const satisfies readonly MetricDeclaration[];

type SdkMetricName = (typeof SDK_METRICS)[number]['name'];

let sink: MetricsSink | undefined;

export function configureMetrics(next: MetricsSink): void {
  sink = next;
}

export const metrics = {
  inc(name: SdkMetricName, labels?: MetricLabels): void {
    try {
      sink?.inc(name, labels);
    } catch {
    }
  },

  set(name: SdkMetricName, value: number, labels?: MetricLabels): void {
    try {
      sink?.set(name, value, labels);
    } catch {
    }
  }
};
