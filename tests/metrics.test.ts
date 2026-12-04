import { describe, expect, it, vi } from 'vitest';
import { configureMetrics, metrics } from '../src/metrics.js';

describe('metrics', () => {
  it('forwards calls to the configured sink', () => {
    const sink = { inc: vi.fn(), set: vi.fn() };
    configureMetrics(sink);

    metrics.inc('intents_indexer_events_total', { indexer: 'order', result: 'processed' });
    metrics.set('intents_indexer_head_block', 42, { indexer: 'order' });

    expect(sink.inc).toHaveBeenCalledWith('intents_indexer_events_total', { indexer: 'order', result: 'processed' });
    expect(sink.set).toHaveBeenCalledWith('intents_indexer_head_block', 42, { indexer: 'order' });
  });

  it('does not propagate a sink failure', () => {
    configureMetrics({
      inc: () => {
        throw new Error('sink down');
      },
      set: () => {
        throw new Error('sink down');
      }
    });

    expect(() => metrics.inc('intents_indexer_ws_reconnects_total', { indexer: 'order' })).not.toThrow();
    expect(() => metrics.set('intents_indexer_event_queue_size', 1, { indexer: 'order' })).not.toThrow();
  });
});
